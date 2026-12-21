import { readFileSync } from 'node:fs';

const path = process.argv[2];
if (!path) {
  console.error('Usage: node payout-benchmark.mjs observations.jsonl');
  process.exit(2);
}
const windowMs = 5000;
const freshnessMs = 15_000;
const threshold = 85;
const rows = readFileSync(path,'utf8').split(/\r?\n/).filter(line=>line.trim()).map((line,index) => {
  const r = JSON.parse(line);
  if (typeof r.source!=='string' || typeof r.pair!=='string' || !['live','otc'].includes(r.market) ||
      (r.market==='otc') !== /_otc$/i.test(r.pair) || typeof r.scope!=='string' ||
      !['demo','real'].includes(r.account) || !Number.isInteger(r.expiry) ||
      !Number.isInteger(r.observedAt) || !Number.isInteger(r.receivedAt) ||
      r.receivedAt < r.observedAt || typeof r.active!=='boolean' ||
      (r.active && (!Number.isFinite(r.percent) || r.percent<0 || r.percent>100))) {
    throw new Error('Invalid observation at line '+(index+1));
  }
  return r;
});
const percentiles = values => {
  if (!values.length) return null;
  const sorted = values.slice().sort((a,b)=>a-b);
  const at = p => sorted[Math.ceil(p*sorted.length)-1];
  return {p50:at(.5),p95:at(.95),max:sorted.at(-1)};
};
const key = row => JSON.stringify([row.pair,row.market,row.scope,row.account,row.expiry]);
const refs = rows.filter(row=>row.source==='terminal');
const sources = [...new Set(rows.map(row=>row.source))].filter(source=>source!=='terminal');
const comparison = sources.map(source => {
  const readings = rows.filter(row=>row.source===source);
  const matchedPairs = new Set();
  let matched=0, exact=0, falsePass=0, falseReject=0, stale=0, unavailable=0;
  const age=[], error=[], changes=[];
  for (const referee of refs) {
    const options=readings.filter(row=>key(row)===key(referee) &&
      row.observedAt<=referee.observedAt && row.receivedAt<=referee.receivedAt &&
      referee.observedAt-row.observedAt<=windowMs);
    const last=options.sort((a,b)=>b.observedAt-a.observedAt)[0];
    if (!last) { unavailable++; continue; }
    const lag=referee.receivedAt-last.observedAt;
    if (lag>freshnessMs) { stale++; continue; }
    matched++;
    matchedPairs.add(referee.pair.replace(/_otc$/i,''));
    age.push(lag);
    if (last.active===referee.active && (!last.active || last.percent===referee.percent)) exact++;
    if (last.active && referee.active) error.push(Math.abs(last.percent-referee.percent));
    const eligible = row => row.active && row.percent>=threshold;
    if (eligible(last) && !eligible(referee)) falsePass++;
    if (!eligible(last) && eligible(referee)) falseReject++;
  }
  const grouped = new Map();
  for (const row of readings.slice().sort((a,b)=>a.receivedAt-b.receivedAt)) {
    const k=key(row), previous=grouped.get(k);
    if (previous && row.observedAt>previous.observedAt) changes.push(row.observedAt-previous.observedAt);
    grouped.set(k,row);
  }
  return {
    source,observations:readings.length,matched,distinctCurrencyPairs:matchedPairs.size,
    exactMatch:matched ? exact/matched : null,falsePass,falseReject,unavailable,stale,
    deliveryMs:percentiles(readings.map(row=>row.receivedAt-row.observedAt)),
    observationAgeAtComparisonMs:percentiles(age), providerTimestampStepMs:percentiles(changes),
    meanAbsoluteErrorPp:error.length ? error.reduce((a,b)=>a+b,0)/error.length : null
  };
});
console.log(JSON.stringify({
  referenceRows:refs.length,
  currencyPairsWithReference:new Set(refs.map(row=>row.pair.replace(/_otc$/i,''))).size,
  matchWindowMs:windowMs,threshold,comparison
},null,2));
