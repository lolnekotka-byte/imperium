import { readFileSync } from 'node:fs';
import { pocketFetch } from './pocket-transport.mjs';
import { levelHistoryMinutes } from './static/price-levels.mjs';
import { syntheticSnapshot } from './static/synthetic-market.mjs';

const catalog = JSON.parse(readFileSync(new URL('./assets.json', import.meta.url), 'utf8'));
const configuredAssets = (process.env.MARKET_PAIRS || '').split(',').map(value => value.trim()).filter(Boolean);
export const pairs = configuredAssets.length ? catalog.filter(asset => configuredAssets.includes(asset.id)) : catalog;
const assetsById = new Map(pairs.map(asset => [asset.id,asset]));
const presets = [5,10,15,30,45,60,90,120,180,240,300,600,900,1200,1800,2700,3600,7200,10800,14400,21600,28800,43200,86400];
const allowedExpiries = (process.env.EXPIRIES_SECONDS || '').trim();
export const customExpiry = !allowedExpiries;
export function inExpiryRange(value) {
  return Number.isInteger(value) && value >= 5 && value <= 86400;
}
export const expiries = [...new Set(allowedExpiries ? allowedExpiries.split(',').map(Number) : presets)].filter(inExpiryRange);
export function allowedExpiry(value) {
  return inExpiryRange(value) && (customExpiry || expiries.includes(value));
}
export const marketProvider = process.env.MARKET_DATA_PROVIDER || 'synthetic';
const cache = new Map();

export class FeedError extends Error {}

function validCandle(candle) {
  return Number.isInteger(candle?.time) && candle.time % 60 === 0 &&
    [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite);
}

async function* otcfeedQuotes(symbol, headers, signal) {
  const url = new URL('https://otcfeed.com/v1/stream');
  url.searchParams.set('symbol', symbol);
  const response = await fetch(url, { headers, signal });
  if (!response.ok || !response.body) throw new FeedError('Текущая цена временно недоступна.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream:true });
      if (buffer.length > 32768) break;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) {
        const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5)).join('\n');
        if (!payload) continue;
        const candle = JSON.parse(payload);
        if (candle.symbol && candle.symbol !== symbol) continue;
        if (candle.payout?.active === false) throw new FeedError('Этот актив сейчас закрыт.');
        const observedAt = candle.at < 1e12 ? candle.at * 1000 : candle.at;
        const now = Date.now();
        if (validCandle(candle) && candle.time === Math.floor(now / 60000) * 60 &&
            Number.isFinite(observedAt) && observedAt >= now - 5000 && observedAt <= now + 1000) {
          yield { ...candle, observedAt };
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function formingMinute(symbol, headers) {
  for await (const quote of otcfeedQuotes(symbol, headers, AbortSignal.timeout(4500))) return quote;
  throw new FeedError('Свежая цена текущей свечи недоступна.');
}

export function liveQuoteStream(pair, signal) {
  const symbol = assetsById.get(pair)?.feed;
  const key = process.env.OTCFEED_API_KEY;
  if (marketProvider !== 'otcfeed' || !symbol || !key) throw new FeedError('Для живой проверки нужен активный источник OTCFeed, ключ и поддерживаемый актив.');
  return otcfeedQuotes(symbol, { Authorization:'Bearer ' + key }, signal);
}

async function otcfeed(pair, confirmedOnly) {
  const symbol = assetsById.get(pair)?.feed;
  if (!symbol) throw new FeedError('Временный источник пока не предоставляет котировки этого актива.');
  const url = new URL('https://otcfeed.com/v1/candles');
  url.search = new URLSearchParams({ symbol, tf: '1m', limit: String(levelHistoryMinutes) });
  const key = process.env.OTCFEED_API_KEY;
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new FeedError('Поставщик котировок временно недоступен.');
  const body = await response.json();
  if (!body.ok || body.broker !== 'pocketoption' || body.symbol !== symbol ||
      !Array.isArray(body.candles)) throw new FeedError('Данные по выбранной паре недоступны.');
  const candles = body.candles.filter(row => row?.complete === true && validCandle(row));
  const delayed = Number(body.delayed_minutes || 0) > 0 || body.tier === 'preview';
  const active = body.payout?.active !== false;
  return {
    candles, delayed, active,
    forming: delayed || !active || confirmedOnly ? null : await formingMinute(symbol, headers)
  };
}

// Official API requests in this adapter must use pocketFetch(url, options).
// pocketFetch requires the HTTPS gateway and exact POCKET_API_HOSTS; no direct fallback.
// Future partner adapter contract: (pair, confirmedOnly) => { candles, forming, delayed, active }.
async function pocketOption(_pair, _confirmedOnly) {
  throw new FeedError('Адаптер Pocket Option ожидает документацию партнёрского API.');
}

export async function snapshot(pair, confirmedOnly = false) {
  if (marketProvider === 'synthetic') {
    if (!assetsById.has(pair)) throw new FeedError('Выбранный актив недоступен.');
    return syntheticSnapshot(pair, Date.now(), confirmedOnly);
  }
  const key = pair + (confirmedOnly ? ':closed' : '');
  const now = Date.now();
  const current = cache.get(key);
  if (current && current.until > now) return current.pending;
  const get = { otcfeed, pocket_option: pocketOption }[marketProvider];
  if (!get) throw new FeedError('Источник котировок не настроен.');
  const pending = get(pair, confirmedOnly).catch(error => {
    throw error instanceof FeedError ? error : new FeedError('Не удалось получить котировки. Попробуйте ещё раз.');
  });
  const entry = { until: Infinity, pending };
  cache.set(key, entry);
  pending.then(() => { entry.until = Date.now() + 1500; }, () => { entry.until = Date.now() + 2000; });
  return pending;
}

export function liveWindow(data) {
  if (data.delayed) throw new FeedError('Котировки приходят с задержкой. Для M1 нужен свежий поток.');
  if (!data.active) throw new FeedError('Этот актив сейчас закрыт.');
  return data;
}
