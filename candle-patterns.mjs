const patterns = {
  bullishEngulfing: { name:'Бычье поглощение', direction:'up' },
  bearishEngulfing: { name:'Медвежье поглощение', direction:'down' },
  bullishHarami: { name:'Бычий харами', direction:'up' },
  bearishHarami: { name:'Медвежий харами', direction:'down' },
  hammer: { name:'Молот', direction:'up' },
  shootingStar: { name:'Падающая звезда', direction:'down' }
};

function geometry(candle) {
  const bottom = Math.min(candle.open, candle.close);
  const top = Math.max(candle.open, candle.close);
  return { bottom, top, body:top - bottom, color:Math.sign(candle.close - candle.open) };
}

function valid(candle) {
  return candle && [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite) &&
    candle.high >= Math.max(candle.open, candle.close) && candle.low <= Math.min(candle.open, candle.close);
}

export function detectPatterns(candles, now) {
  const currentMinute = Math.floor(now / 60_000) * 60;
  const byTime = new Map(candles.map(candle => [candle.time, candle]));
  const window = [240, 180, 120, 60].map(offset => byTime.get(currentMinute - offset));
  if (!window.every(valid)) return [];
  const [oldest, beforePrevious, previous, latest] = window;
  const prior = geometry(previous);
  const current = geometry(latest);
  const hits = [];

  if (current.color * prior.color === -1 &&
      current.bottom <= prior.bottom && current.top >= prior.top && current.body > prior.body) {
    hits.push(current.color > 0 ? patterns.bullishEngulfing : patterns.bearishEngulfing);
  }

  const averagePriorBody = (geometry(oldest).body + geometry(beforePrevious).body) / 2;
  if (prior.color !== 0 && current.body > 0 && current.body <= prior.body / 2 &&
      prior.body > averagePriorBody && current.bottom >= prior.bottom && current.top <= prior.top) {
    hits.push(prior.color < 0 ? patterns.bullishHarami : patterns.bearishHarami);
  }

  const lowerWick = current.bottom - latest.low;
  const upperWick = latest.high - current.top;
  if (current.body > 0) {
    if (previous.close < oldest.close && latest.low <= previous.low &&
        lowerWick >= 2 * current.body && upperWick <= current.body / 2) hits.push(patterns.hammer);
    if (previous.close > oldest.close && latest.high >= previous.high &&
        upperWick >= 2 * current.body && lowerWick <= current.body / 2) hits.push(patterns.shootingStar);
  }
  return hits;
}
