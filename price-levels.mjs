const minute = 60;
const block = 5 * minute;
export const levelHistoryMinutes = 40;

function completedBlocks(byTime, before) {
  const end = Math.floor(before / block) * block;
  const bars = [];
  for (let time = end - 6 * block; time < end; time += block) {
    const parts = Array.from({ length:5 }, (_, index) => byTime.get(time + index * minute));
    if (parts.some(part => !part)) return [];
    bars.push({
      high:Math.max(...parts.map(part => part.high)),
      low:Math.min(...parts.map(part => part.low)),
      close:parts.at(-1).close
    });
  }
  return bars;
}

export function detectLevelSignal(candles, forming, now) {
  const current = Math.floor(now / 60_000) * minute;
  const observedAt = forming?.observedAt;
  if (forming?.time !== current || !Number.isFinite(observedAt) ||
      observedAt < now - 5000 || observedAt > now + 1000 || !Number.isFinite(forming.close)) return null;
  const byTime = new Map(candles.map(bar => [bar.time, bar]));
  const trigger = byTime.get(current - minute);
  const previous = byTime.get(current - 2 * minute);
  if (!trigger || !previous) return null;

  // Levels must have existed before the one-minute candle that tests them.
  const bars = completedBlocks(byTime, trigger.time);
  if (bars.length !== 6) return null;
  const ranges = bars.map(bar => bar.high - bar.low).sort((a,b) => a - b);
  const typicalRange = (ranges[2] + ranges[3]) / 2;
  if (!(typicalRange > 0)) return null;
  const tolerance = typicalRange * .1;
  const trend = Math.sign(bars.at(-1).close - bars.at(-3).close);
  const support = Math.min(...bars.map(bar => bar.low));
  const resistance = Math.max(...bars.map(bar => bar.high));
  const price = forming.close;
  const candidates = [];

  if (trend > 0 && previous.close <= resistance && trigger.close > resistance + tolerance &&
      price >= resistance) candidates.push({ direction:'up', rule:'level_breakout', level:resistance });
  if (trend < 0 && previous.close >= support && trigger.close < support - tolerance &&
      price <= support) candidates.push({ direction:'down', rule:'level_breakout', level:support });
  if (trend >= 0 && trigger.low >= support - tolerance && trigger.low <= support + tolerance &&
      trigger.close > trigger.open && trigger.close > support + tolerance && price >= support) {
    candidates.push({ direction:'up', rule:'level_rejection', level:support });
  }
  if (trend <= 0 && trigger.high >= resistance - tolerance && trigger.high <= resistance + tolerance &&
      trigger.close < trigger.open && trigger.close < resistance - tolerance && price <= resistance) {
    candidates.push({ direction:'down', rule:'level_rejection', level:resistance });
  }
  return candidates.length === 1 ? candidates[0] : null;
}
