import { pairs, snapshot, liveWindow } from './market.mjs';
import { quickPairs, selectQuickSignal } from './static/quick-start.mjs';

export const quickAssets = quickPairs.filter(id => pairs.some(asset => asset.id === id && asset.feed));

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
  if (snapshots.length === 0) {
    return { state:'market_unavailable', message:'Свежие котировки для быстрого старта недоступны.', scanned:0 };
  }
  return rankSnapshots(snapshots);
}

export async function recheckQuickMarket(original) {
  try {
    const data = liveWindow(await snapshot(original.pair));
    const latest = rankSnapshots([{ pair:original.pair, data }]);
    if (latest.state === 'signal' && latest.direction === original.direction && latest.entryAt === original.entryAt) {
      return { ...latest, scanned:original.scanned };
    }
  } catch {
    // A cached recommendation must not survive a failed quote refresh.
  }
  return { state:'no_signal', message:'Сигнал не подтвердился при обновлении котировки.', scanned:original.scanned };
}
