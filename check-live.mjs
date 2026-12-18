import { snapshot, liveWindow, liveQuoteStream } from './market.mjs';
import { analyze, confirmationWindow } from './static/strategy.mjs';

const pair = process.argv[2] || 'EURUSD_otc';
const target = 10;
const timeout = AbortSignal.timeout(35 * 60_000);
const log = data => console.log(JSON.stringify({ pair, ...data }));
const open = new Map();
const seenEntries = new Set();
const stats = { correct:0, incorrect:0, ties:0, skipped:0 };
let lastMinute;
let latestQuote;
let pendingClose;
let evaluating = false;
let finished = 0;

async function evaluate(quote, confirmAt) {
  evaluating = true;
  const start = Date.now();
  try {
    const data = liveWindow(await snapshot(pair, true));
    const at = Date.now();
    const forming = latestQuote ?? quote;
    const result = analyze({ ...data, forming }, at, confirmAt);
    if (result.state === 'waiting_for_close') {
      pendingClose = result.confirmAt;
      return;
    }
    pendingClose = undefined;
    if (result.state !== 'signal' || at >= result.entryUntil || seenEntries.has(result.entryAt)) {
      stats.skipped++;
      log({ event:'skip', time:at, reason:result.message || 'Окно входа прошло или уже проверяется.' });
      return;
    }
    seenEntries.add(result.entryAt);
    open.set(result.entryAt, { ...result, issuedAt:at });
    log({ event:'signal', issuedAt:at, analysisMs:at - start, quoteAgeMs:at - forming.observedAt, ...result });
  } catch (error) {
    pendingClose = undefined;
    stats.skipped++;
    log({ event:'skip', time:Date.now(), reason:error.message });
  } finally {
    evaluating = false;
  }
}

function settle(quote) {
  for (const [id, trade] of open) {
    const observedAt = quote.observedAt;
    if (!trade.entry) {
      if (observedAt >= trade.entryUntil) {
        open.delete(id);
        stats.skipped++;
        log({ event:'skip', time:observedAt, rule:trade.rule, reason:'Нет котировки в окне входа.' });
      } else if (observedAt >= Math.max(trade.entryAt, trade.issuedAt)) {
        trade.entry = { observedAt, price:quote.close };
      }
      continue;
    }
    if (observedAt < trade.expiresAt) continue;
    open.delete(id);
    if (observedAt > trade.expiresAt + 2500) {
      stats.skipped++;
      log({ event:'skip', time:observedAt, rule:trade.rule, reason:'Нет свежей котировки на экспирации.' });
      continue;
    }
    const actual = Math.sign(quote.close - trade.entry.price);
    const score = actual === 0 ? 'ties' : (actual > 0) === (trade.direction === 'up') ? 'correct' : 'incorrect';
    stats[score]++;
    finished++;
    log({ event:'outcome', rule:trade.rule, entryAt:trade.entryAt, direction:trade.direction, outcome:score,
      entry:trade.entry, entryDelayMs:trade.entry.observedAt - trade.entryAt,
      exit:{ observedAt, price:quote.close }, exitDelayMs:observedAt - trade.expiresAt });
  }
}

try {
  let quotes = liveQuoteStream(pair, timeout);
  liveWindow(await snapshot(pair, true));
  while (finished < target && !timeout.aborted) {
    for await (const quote of quotes) {
      latestQuote = quote;
      settle(quote);
      if (finished >= target) break;
      if (evaluating || finished + open.size >= target) continue;
      const now = Date.now();
      if (pendingClose !== undefined) {
        if (now >= pendingClose + confirmationWindow) {
          stats.skipped++;
          log({ event:'skip', time:now, reason:'Закрытие M5 не подтверждено в окне входа.' });
          pendingClose = undefined;
        } else if (now >= pendingClose) {
          void evaluate(quote, pendingClose);
        }
      } else if (quote.time !== lastMinute && now % 60_000 >= 25_000 && now % 60_000 < 35_000) {
        lastMinute = quote.time;
        void evaluate(quote);
      }
    }
    if (finished < target && !timeout.aborted) quotes = liveQuoteStream(pair, timeout);
  }
} catch (error) {
  if (!timeout.aborted) log({ event:'unavailable', reason:error.message });
}
log({ event:'summary', target, finished, ...stats });
if (finished < target) process.exitCode = 1;
