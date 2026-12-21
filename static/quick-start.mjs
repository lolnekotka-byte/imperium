import { analyze } from './strategy.mjs';
import { isOtc, isWeekend } from './market-hours.mjs';

export const quickEntryLead = 5000;

function rank(pair, data, now, currentMinute) {
  const forming = data.forming;
  if (forming?.time !== currentMinute || !Number.isFinite(forming.close) ||
      !Number.isFinite(forming.observedAt) || now - forming.observedAt > 5000 ||
      forming.observedAt - now > 1000) return null;
  const byTime = new Map(data.candles.map(candle => [candle.time,candle]));
  const recent = Array.from({ length:15 }, (_,index) =>
    byTime.get(currentMinute - (index + 1) * 60)).filter(Boolean);
  const normalRange = recent.reduce((sum,candle) => sum + candle.high - candle.low,0) / recent.length;
  const last = recent[0] ?? forming;
  const momentum = forming.close - (recent[2] ?? last).close;
  const signal = analyze(data, now, undefined, { useLevels:true, expirySeconds:60 });
  const fallback = (signal.state !== 'signal' || signal.entryAt - now < quickEntryLead);
  if (fallback) {
    const nextMinute = (currentMinute + 60) * 1000;
    const entryAt = nextMinute - now < quickEntryLead ? nextMinute + 60_000 : nextMinute;
    const change = momentum || forming.close - forming.open || last.close - last.open;
    return {
      state:'signal', pair, direction:change < 0 ? 'down' : 'up',
      entryAt, entryUntil:entryAt + 1000, expiresAt:entryAt + 60_000,
      confirmations:0, strength:normalRange > 0 ? Math.abs(momentum) / normalRange : 0
    };
  }

  const side = signal.direction === 'up' ? 1 : -1;
  const impulse = side * momentum;
  const trend = side * (forming.close - (recent[14] ?? last).close);
  const body = side * (last.close - last.open);
  const candleRange = last.high - last.low;
  const alignedBody = candleRange > 0 && body >= candleRange / 2;
  const alignedPattern = signal.patterns.some(pattern => pattern.direction === signal.direction);
  const matchingM5 = signal.level !== undefined && analyze(data,now).direction === signal.direction;
  const confirmations = impulse > 0 && trend > 0
    ? Number(alignedBody) + Number(alignedPattern) + Number(matchingM5) : 0;
  const entryAt = Math.ceil(signal.entryAt / 60_000) * 60_000;
  const shift = entryAt - signal.entryAt;
  return {
    ...signal, pair, entryAt, entryUntil:signal.entryUntil + shift, expiresAt:signal.expiresAt + shift,
    confirmations, strength:normalRange > 0 ? impulse / normalRange : 0
  };
}

export function selectQuickSignal(snapshots, now) {
  const currentMinute = Math.floor(now / 60_000) * 60;
  const weekend = isWeekend(now);
  return snapshots.filter(({pair}) => !weekend || isOtc(pair))
    .map(({ pair,data }) => rank(pair,data,now,currentMinute))
    .filter(signal => signal && (isOtc(signal.pair) || !isWeekend(signal.entryAt))).sort((a,b) =>
    b.confirmations - a.confirmations || b.strength - a.strength
  )[0] ?? { state:'market_unavailable', message:'Свежие котировки для быстрого старта недоступны.' };
}
