import { levelHistoryMinutes } from './price-levels.mjs';

export function syntheticSnapshot(pair, now, confirmedOnly = false) {
  const current = Math.floor(now / 60000) * 60;
  let seed = 0;
  for (const character of pair) seed = (Math.imul(seed,31) + character.charCodeAt(0)) >>> 0;
  const price = seconds => {
    const minute = (seconds - 1800000000) / 60;
    return 100 + 8 * Math.sin(minute / 24 + seed % 629 / 100) +
      2 * Math.sin(minute / 4.2 + seed % 271 / 43) +
      .45 * Math.sin(minute * 2.3 + seed % 97 / 15);
  };
  const candle = (time,end) => {
    const open = price(time);
    const close = price(end);
    const steps = Math.floor((end - time) / 5);
    const readings = Array.from({ length:steps + 1 }, (_,i) => price(time + i * 5));
    return { time, open, close, high:Math.max(close,...readings), low:Math.min(close,...readings) };
  };
  const candles = Array.from({ length:levelHistoryMinutes }, (_,index) => {
    const time = current - (levelHistoryMinutes - index) * 60;
    return candle(time,time + 60);
  });
  const forming = confirmedOnly ? null : { ...candle(current,now / 1000), observedAt:now };
  return { candles, forming, delayed:false, active:true };
}
