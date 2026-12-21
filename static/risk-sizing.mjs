export function stakeAtStep(firstStake, multiplier, step) {
  const stake = Math.round(firstStake * (multiplier / 100) ** step);
  return Math.min(stake,Number.MAX_SAFE_INTEGER);
}

export function seriesExposure(firstStake, multiplier, covers) {
  let total = 0;
  for (let step=0;step<=covers;step++) {
    total = Math.min(total+stakeAtStep(firstStake,multiplier,step),Number.MAX_SAFE_INTEGER);
  }
  return total;
}
