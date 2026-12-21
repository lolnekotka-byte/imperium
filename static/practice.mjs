export function practice(pair, seconds, now = Date.now()) {
  const entryAt = now + 6000;
  return {
    state:'signal', source:'random_demo', message:'Демо · случайный выбор',
    pair, direction:Math.random() < 0.5 ? 'up' : 'down',
    serverNow:now, entryAt, entryUntil:entryAt + 1000, expiresAt:entryAt + seconds * 1000
  };
}
