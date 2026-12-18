import { setTimeout as sleep } from 'node:timers/promises';
import { liveQuoteStream, marketProvider } from './market.mjs';
import { scanQuickMarket } from './quick-market.mjs';
import { quickEntryLead } from './static/quick-start.mjs';

const target = Number(process.argv[2] ?? 10);
if (!Number.isInteger(target) || target < 1 || target > 1000) throw new Error('Укажите количество проверок от 1 до 1000.');
const runLimit = AbortSignal.timeout(Math.max(35, target * 7) * 60_000);
const stats = { correct:0, incorrect:0, tie:0, noSignal:0, unscored:0 };
const report = entry => console.log(JSON.stringify(entry));
const settled = () => stats.correct + stats.incorrect + stats.tie;

async function observe(signal) {
  const deadline = AbortSignal.timeout(Math.max(1, signal.expiresAt + 3000 - Date.now()));
  const combined = AbortSignal.any([runLimit, deadline]);
  let entry;
  try {
    for await (const quote of liveQuoteStream(signal.pair, combined)) {
      const at = quote.observedAt;
      if (!entry) {
        if (at >= signal.entryUntil) break;
        if (at >= signal.entryAt) entry = { at, price:quote.close };
      } else if (at >= signal.expiresAt) {
        if (at > signal.expiresAt + 2500) break;
        const actual = Math.sign(quote.close - entry.price);
        const outcome = actual === 0 ? 'tie' : (actual > 0) === (signal.direction === 'up') ? 'correct' : 'incorrect';
        return { outcome, entry, exit:{ at, price:quote.close } };
      }
    }
    return { outcome:'unscored', entry, reason:'Нет котировки в допустимом окне входа или экспирации.' };
  } catch (error) {
    return { outcome:'unscored', entry, reason:combined.aborted ? 'Окно проверки истекло.' : error.message };
  }
}

try {
  if (marketProvider !== 'otcfeed' || !process.env.OTCFEED_API_KEY) {
    throw new Error('Для живой проверки быстрого старта нужны MARKET_DATA_PROVIDER=otcfeed и OTCFEED_API_KEY.');
  }
  while (settled() < target && !runLimit.aborted) {
    const now = Date.now();
    const scanAt = (Math.floor((now - 25000) / 60000) + 1) * 60000 + 25000;
    await sleep(scanAt - now, undefined, { signal:runLimit });
    const signal = await scanQuickMarket();
    if (signal.state !== 'signal' || signal.entryAt - Date.now() < quickEntryLead) {
      stats.noSignal++;
      report({ event:'skip', at:Date.now(), scanned:signal.scanned,
        reason:signal.message || 'До входа осталось меньше пяти секунд.' });
      continue;
    }
    report({ event:'signal', loggedAt:Date.now(), ...signal });
    const result = await observe(signal);
    stats[result.outcome]++;
    report({ event:'outcome', pair:signal.pair, entryAt:signal.entryAt, expiresAt:signal.expiresAt, ...result });
  }
} catch (error) {
  if (!runLimit.aborted) report({ event:'unavailable', reason:error.message });
}
report({ event:'summary', target, finished:settled(), ...stats });
if (settled() < target) process.exitCode = 1;
