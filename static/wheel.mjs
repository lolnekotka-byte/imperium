export const wheelStartsAt = Date.parse('2026-12-18T00:00:00+02:00');
export const wheelEndsAt = Date.parse('2027-01-10T22:00:00Z');
export const wheelIsOpen = now => now >= wheelStartsAt && now < wheelEndsAt;

export const wheelSectors = ['lose','retry','meme','lose','retry','meme','lose','retry','meme'];
export const wheelSectorAngle = 360 / wheelSectors.length;
const playable = wheelSectors.map((result, index) => index).filter(index => wheelSectors[index] !== 'meme');

export function wheelStop(spinNumber, chooseIndex) {
  const near = spinNumber % 3 === 0;
  const side = spinNumber % 6 === 0 ? -1 : 1;
  const candidates = near ? playable.filter(index =>
    wheelSectors[(index + side + wheelSectors.length) % wheelSectors.length] === 'meme'
  ) : playable;
  const sector = candidates[chooseIndex(candidates.length)];
  const offset = near ? side * (wheelSectorAngle / 2 - 3) : 0;
  return { sector, offset, result:wheelSectors[sector] };
}
