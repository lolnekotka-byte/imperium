import { pairs, marketProvider, snapshot, liveWindow } from './market.mjs';
import { selectQuickSignal } from './static/quick-start.mjs';
import { isOtc, isWeekend } from './static/market-hours.mjs';

export function quickAssetsFor(weekend, eligible = () => true) {
  const available = pairs.filter(asset => (!weekend || isOtc(asset.id)) && eligible(asset.id));
  return marketProvider === 'otcfeed'
    ? ['forex','crypto','stocks'].flatMap(category =>
      available.filter(asset => asset.category === category && asset.feed).slice(0,4).map(asset => asset.id))
    : available.map(asset => asset.id);
}

export const quickAssets = [...new Set([...quickAssetsFor(false), ...quickAssetsFor(true)])];

function rankSnapshots(snapshots) {
  const now = Date.now();
  const result = selectQuickSignal(snapshots, now);
  const selected = snapshots.find(snapshot => snapshot.pair === result.pair);
  const quoteAgeMs = selected ? now - selected.data.forming.observedAt : null;
  return { ...result, scanned:snapshots.length, decidedAt:now, quoteAgeMs };
}

export async function scanQuickMarket(eligible) {
  const candidates = quickAssetsFor(isWeekend(Date.now()),eligible);
  const read = async pair => ({ pair, data:liveWindow(await snapshot(pair)) });
  const attempts = [];
  const batch = marketProvider === 'otcfeed' ? 6 : Math.max(1,candidates.length);
  for (let index=0;index<candidates.length;index+=batch) {
    attempts.push(...await Promise.allSettled(candidates.slice(index,index+batch).map(read)));
  }
  const snapshots = attempts.filter(attempt => attempt.status === 'fulfilled').map(attempt => attempt.value);
  return rankSnapshots(snapshots);
}
