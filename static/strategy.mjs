import { detectPatterns } from './candle-patterns.mjs';
import { detectLevelSignal } from './price-levels.mjs';

const minute = 60_000;
const fiveMinutes = 5 * minute;
export const confirmationWindow = 6000;

const noSignal = message => ({ state:'no_signal', message });

function candleDirection(candles, forming, start, end) {
  const byTime = new Map(candles.map(candle => [candle.time * 1000, candle]));
  if (forming) byTime.set(forming.time * 1000, forming);
  for (let time = start; time < end; time += minute) {
    if (!byTime.has(time)) return null;
  }
  const open = byTime.get(start).open;
  const close = byTime.get(end - minute).close;
  return close > open ? 'up' : close < open ? 'down' : null;
}

function signal(direction, entryAt, rule, expirySeconds) {
  const entryUntil = rule === 'm5_close_confirmed' ? entryAt + confirmationWindow : entryAt + 1000;
  const expiresAt = entryAt + expirySeconds * 1000;
  return { state:'signal', direction, rule, entryAt, entryUntil:Math.min(entryUntil, expiresAt), expiresAt };
}

const opposite = direction => direction === 'up' ? 'down' : 'up';
const noDirection = () => noSignal('Нет сигнала. Не удалось определить направление свечи M5.');

function analyzeDirection({ candles, forming }, now, confirmAt, expirySeconds) {
  if (confirmAt !== undefined) {
    if (now < confirmAt) return { state:'waiting_for_close', confirmAt };
    if (now >= confirmAt + Math.min(confirmationWindow, expirySeconds * 1000)) return noDirection();
    const direction = candleDirection(candles, null, confirmAt - fiveMinutes, confirmAt);
    return direction ? signal(opposite(direction), confirmAt, 'm5_close_confirmed', expirySeconds) :
      { state:'waiting_for_close', confirmAt };
  }

  const currentMinute = Math.floor(now / minute) * minute;
  const m5Start = Math.floor(currentMinute / fiveMinutes) * fiveMinutes;
  const m5End = m5Start + fiveMinutes;
  const nextMinute = currentMinute + minute;
  const remaining = m5End - now;
  if (forming?.time * 1000 !== currentMinute || !Number.isFinite(forming.observedAt) ||
      now - forming.observedAt > 5000 || forming.observedAt > now + 1000) return noDirection();
  const direction = candleDirection(candles, forming, m5Start, nextMinute);
  if (!direction) return noDirection();

  if (remaining <= 40_000) {
    const entryAt = m5End - 1000;
    if (entryAt - now < 1500) return noSignal('До закрытия M5 осталось слишком мало времени.');
    return signal(opposite(direction), entryAt, 'm5_early_reversal', expirySeconds);
  }
  if (remaining >= 120_000) return signal(direction, nextMinute, 'm5_continuation', expirySeconds);
  if (nextMinute < m5End) return signal(direction, nextMinute, 'm5_fallback', expirySeconds);
  return { state:'waiting_for_close', confirmAt:m5End };
}

export function analyze(data, now, confirmAt, { useLevels = false, expirySeconds = 60 } = {}) {
  const patterns = detectPatterns(data.candles, now);
  const nextM1 = (Math.floor(now / minute) + 1) * minute;
  if (useLevels && confirmAt === undefined && nextM1 - now >= 2500) {
    const level = detectLevelSignal(data.candles, data.forming, now);
    if (level) return { ...signal(level.direction, nextM1, level.rule, expirySeconds), level:level.level, patterns };
  }
  const base = analyzeDirection(data, now, confirmAt, expirySeconds);
  if (base.state === 'waiting_for_close') return base;
  return { ...base, patterns };
}
