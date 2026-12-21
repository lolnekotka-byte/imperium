import { analyze } from './strategy.mjs';

export const quickPairs = [
  'EURUSD_otc','GBPUSD_otc','USDJPY_otc','AUDUSD_otc',
  'USDCAD_otc','USDCHF_otc','NZDUSD_otc','EURGBP_otc'
];
export const quickEntryLead = 5000;

function rank(pair, data, now) {
  const signal = analyze(data, now, undefined, { useLevels:true, expirySeconds:60 });
  if (signal.state !== 'signal' || signal.entryAt - now < quickEntryLead) return null;

  const currentMinute = Math.floor(now / 60_000) * 60;
  const byTime = new Map(data.candles.map(candle => [candle.time,candle]));
  const recent = Array.from({ length:15 }, (_,index) => byTime.get(currentMinute - (index + 1) * 60));
  if (recent.some(candle => !candle)) return null;
  const last = recent[0];
  const side = signal.direction === 'up' ? 1 : -1;
  const impulse = side * (data.forming.close - recent[2].close);
  const trend = side * (data.forming.close - recent[14].close);
  const body = side * (last.close - last.open);
  const candleRange = last.high - last.low;
  const normalRange = recent.reduce((sum,candle) => sum + candle.high - candle.low,0) / recent.length;
  if (!(impulse > 0 && trend > 0 && normalRange > 0)) return null;

  const alignedBody = candleRange > 0 && body >= candleRange / 2;
  const alignedPattern = signal.patterns.some(pattern => pattern.direction === signal.direction);
  const matchingM5 = signal.level !== undefined && analyze(data,now).direction === signal.direction;
  const confirmations = Number(alignedBody) + Number(alignedPattern) + Number(matchingM5);
  if (confirmations === 0) return null;
  return { ...signal, pair, confirmations, strength:impulse / normalRange };
}

export function selectQuickSignal(snapshots, now) {
  return snapshots.map(({ pair,data }) => rank(pair,data,now)).filter(Boolean).sort((a,b) =>
    b.confirmations - a.confirmations || b.strength - a.strength || quickPairs.indexOf(a.pair) - quickPairs.indexOf(b.pair)
  )[0] ?? { state:'no_signal', message:'Сейчас нет сигнала с несколькими подтверждениями.' };
}
