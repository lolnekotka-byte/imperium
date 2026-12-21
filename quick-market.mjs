import { pairs, marketProvider, snapshot, liveWindow } from './market.mjs';
import { selectQuickSignal } from './static/quick-start.mjs';

export const quickAssets = marketProvider === 'otcfeed'
  ? ['forex','crypto','stocks'].flatMap(category =>
    pairs.filter(asset => asset.category === category && asset.feed).slice(0,4).map(asset => asset.id))
  : pairs.map(asset => asset.id);

function rankSnapshots(snapshots) {
  const now = Date.now();
  const result = selectQuickSignal(snapshots, now);
  const selected = snapshots.find(snapshot => snapshot.pair === result.pair);
  const quoteAgeMs = selected ? now - selected.data.forming.observedAt : null;
  return { ...result, scanned:snapshots.length, decidedAt:now, quoteAgeMs };
}

export async function scanQuickMarket() {
  const attempts = await Promise.allSettled(quickAssets.map(async pair =>
    ({ pair, data:liveWindow(await snapshot(pair)) })));
  const snapshots = attempts.filter(attempt => attempt.status === 'fulfilled').map(attempt => attempt.value);
  return rankSnapshots(snapshots);
}
