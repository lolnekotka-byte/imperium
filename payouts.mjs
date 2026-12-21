const defaultThreshold = 85;
const maxAge = 15_000;
const pollInterval = 5000;
const clockSkew = 2000;
const comparisonWindow = 5000;
export const payoutUnavailable = 'Нет подтверждённой выплаты для этого актива и срока.';

function normalize(row, now, knownPairs) {
  if (!knownPairs.has(row?.pair) || !Number.isInteger(row.expiry) ||
      row.expiry < 5 || row.expiry > 86400 || typeof row.scope !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,40}$/.test(row.scope) || typeof row.active !== 'boolean' ||
      !Number.isFinite(row.observedAt) || row.observedAt < now - maxAge || row.observedAt > now + clockSkew ||
      (row.active && (!Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100))) return null;
  return { ...row, percent:row.active ? row.percent : null };
}

function configureSources(env, assets) {
  const sources = new Map();
  const symbols = new Map(assets.filter(asset => asset.feed).map(asset => [asset.feed,asset.id]));
  if (env.OTCFEED_API_KEY && env.PAYOUT_USE_OTCFEED === '1') {
    sources.set('otcfeed',async () => {
      const json = await pullJson('https://otcfeed.com/v1/symbols',env.OTCFEED_API_KEY);
      if (!json?.ok || !Array.isArray(json.symbols)) throw new Error('Invalid OTCFeed catalog');
      return json.symbols.filter(row => row.broker === 'pocketoption' && row.live === true &&
        symbols.has(row.symbol) && row.payout).map(row => ({
        pair:symbols.get(row.symbol), expiry:60, scope:'standard',
        percent:row.payout.value, active:row.payout.active, observedAt:row.payout.at * 1000
      }));
    });
  }
  for (const [name,url,key] of [
    ['official',env.PAYOUT_OFFICIAL_URL,env.PAYOUT_OFFICIAL_KEY],
    ['reference',env.PAYOUT_REFERENCE_URL,env.PAYOUT_REFERENCE_KEY]
  ]) {
    if (!url) continue;
    let endpoint;
    try {
      endpoint = new URL(url);
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error();
    } catch {
      sources.set(name,async () => { throw new Error('Invalid payout source URL'); });
      continue;
    }
    sources.set(name,async () => {
      const json = await pullJson(endpoint,key);
      if (!Array.isArray(json?.observations)) throw new Error('Invalid payout observations');
      return json.observations;
    });
  }
  return sources;
}

async function pullJson(url,key) {
  const response = await fetch(url,{
    headers:key ? {Authorization:'Bearer '+key} : {}, redirect:'error',
    signal:AbortSignal.timeout(3500)
  });
  if (!response.ok) {
    const retry = response.headers.get('Retry-After');
    const wait = retry && /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
    throw Object.assign(new Error('Payout HTTP '+response.status),{
      wait:response.status === 429 ? (wait>0 ? wait : 30_000) : 0
    });
  }
  return response.json();
}

export function createPayoutMonitor(db, assets, env = process.env) {
  const mode = env.PAYOUT_MODE || 'off';
  if (!['off','observe','enforce'].includes(mode)) throw new Error('Invalid PAYOUT_MODE.');
  const scope = env.PAYOUT_SCOPE || 'standard';
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(scope)) throw new Error('Invalid PAYOUT_SCOPE.');
  const sources = mode === 'off' ? new Map() : configureSources(env,assets);
  const verified = new Set((env.PAYOUT_VERIFIED_SOURCES || '').split(',').map(s=>s.trim()).filter(Boolean));
  const knownPairs = new Set(assets.map(asset => asset.id));
  const status = new Map();
  const retryAt = new Map();
  let pending;
  db.exec(`
    CREATE TABLE IF NOT EXISTS payout_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), minimum INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payout_latest (
      source TEXT NOT NULL, pair TEXT NOT NULL, expiry INTEGER NOT NULL, scope TEXT NOT NULL,
      percent REAL, active INTEGER NOT NULL, observed_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(source,pair,expiry,scope)
    );
    CREATE TABLE IF NOT EXISTS payout_conflicts (
      pair TEXT NOT NULL, expiry INTEGER NOT NULL, scope TEXT NOT NULL, detected_at INTEGER NOT NULL,
      PRIMARY KEY(pair,expiry,scope)
    );
  `);
  const rowWrite = db.prepare(`
    INSERT INTO payout_latest VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(source,pair,expiry,scope) DO UPDATE SET percent=excluded.percent,active=excluded.active,
      observed_at=excluded.observed_at,received_at=excluded.received_at
    WHERE excluded.observed_at>=payout_latest.observed_at
  `);
  const rows = db.prepare('SELECT * FROM payout_latest WHERE scope=? AND observed_at BETWEEN ? AND ?');
  const readConflicts = db.prepare('SELECT * FROM payout_conflicts WHERE scope=?');
  const setConflict = db.prepare(`
    INSERT INTO payout_conflicts VALUES (?,?,?,?) ON CONFLICT(pair,expiry,scope)
    DO UPDATE SET detected_at=MAX(detected_at,excluded.detected_at)
  `);
  const clearConflict = db.prepare('DELETE FROM payout_conflicts WHERE pair=? AND expiry=? AND scope=?');
  const pruneRows = db.prepare('DELETE FROM payout_latest WHERE observed_at<?');
  const sourceRows = db.prepare('SELECT pair,expiry,scope FROM payout_latest WHERE source=?');
  const removeRow = db.prepare('DELETE FROM payout_latest WHERE source=? AND pair=? AND expiry=? AND scope=?');
  const key = (pair,expiry) => pair+':'+expiry;

  function threshold() {
    return db.prepare('SELECT minimum FROM payout_config WHERE singleton=1').get()?.minimum ?? defaultThreshold;
  }

  function setThreshold(value) {
    if (!Number.isInteger(value) || value < defaultThreshold || value > 100) {
      return { error:'Укажите целый порог от 85 до 100%.' };
    }
    db.prepare(`
      INSERT INTO payout_config VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET minimum=excluded.minimum
    `).run(value);
    return { ok:true, threshold:value };
  }

  function groups(now) {
    const byKey = new Map();
    for (const row of rows.all(scope,now-maxAge,now+clockSkew)) {
      if (!sources.has(row.source)) continue;
      const k = key(row.pair,row.expiry);
      const grouped = byKey.get(k) || [];
      grouped.push(row);
      byKey.set(k,grouped);
    }
    return byKey;
  }

  function conflictAt(grouped) {
    let at = 0;
    for (let i=0;i<grouped.length;i++) {
      for (let j=i+1;j<grouped.length;j++) {
        const a=grouped[i], b=grouped[j];
        if (Math.abs(a.observed_at-b.observed_at)<=comparisonWindow &&
            (a.active!==b.active || (a.active && a.percent!==b.percent))) {
          at = Math.max(at,a.observed_at,b.observed_at);
        }
      }
    }
    return at;
  }

  function reconcile(now) {
    const conflicts = new Map(readConflicts.all(scope).map(row=>[key(row.pair,row.expiry),row]));
    for (const [k,grouped] of groups(now)) {
      const {pair,expiry} = grouped[0];
      const at = conflictAt(grouped);
      if (at) {
        setConflict.run(pair,expiry,scope,at);
        continue;
      }
      const previous = conflicts.get(k);
      if (!previous) continue;
      const after = grouped.filter(row=>verified.has(row.source) && row.active &&
        row.observed_at>previous.detected_at).sort((a,b)=>b.observed_at-a.observed_at);
      if (after.length>=2 && after[0].percent===after[1].percent &&
          after[0].observed_at-after[1].observed_at<=comparisonWindow) clearConflict.run(pair,expiry,scope);
    }
  }

  async function refresh() {
    if (!sources.size) return;
    if (pending) return pending;
    pending = (async () => {
      const due = [...sources].filter(([source]) => (retryAt.get(source) ?? 0) <= Date.now());
      if (!due.length) return;
      const settled = await Promise.allSettled(due.map(([,read]) => read()));
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        let index = 0;
        for (const [source] of due) {
          const batch = settled[index++];
          if (batch.status === 'rejected') {
            if (batch.reason?.wait > 0) retryAt.set(source,now+batch.reason.wait);
            status.set(source,{ok:false,checkedAt:now});
            continue;
          }
          const observations = batch.value.map(row=>normalize(row,now,knownPairs)).filter(Boolean);
          const seen = new Set(observations.map(row=>key(row.pair,row.expiry)+':'+row.scope));
          for (const row of sourceRows.all(source)) {
            if (!seen.has(key(row.pair,row.expiry)+':'+row.scope)) removeRow.run(source,row.pair,row.expiry,row.scope);
          }
          for (const row of observations) {
            rowWrite.run(source,row.pair,row.expiry,row.scope,row.percent,Number(row.active),Math.round(row.observedAt),now);
          }
          status.set(source,{ok:true,checkedAt:now,accepted:observations.length});
        }
        reconcile(now);
        pruneRows.run(now-24*60*60*1000);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    })().finally(()=>{ pending=undefined; });
    return pending;
  }

  function snapshot(now=Date.now()) {
    const selected = new Map();
    if (mode !== 'enforce') return selected;
    const conflicts = new Set(readConflicts.all(scope).map(row=>key(row.pair,row.expiry)));
    for (const [k,grouped] of groups(now)) {
      if (conflicts.has(k) || conflictAt(grouped)) continue;
      const trusted = grouped.filter(row=>verified.has(row.source)).sort((a,b)=>b.observed_at-a.observed_at)[0];
      if (!trusted?.active) continue;
      selected.set(k,{ percent:trusted.percent,expiresAt:trusted.observed_at+maxAge });
    }
    return selected;
  }

  function overview() {
    return {
      mode,threshold:threshold(), scope, sources:Object.fromEntries([...sources.keys()].map(source=>
        [source,{verified:verified.has(source),...status.get(source)}])),
      conflicts:mode === 'off' ? 0 : readConflicts.all(scope).length
    };
  }
  if (sources.size) {
    const tick = () => { void refresh().catch(error=>console.error('Payout monitor:',error.message)); };
    tick();
    setInterval(tick,pollInterval).unref();
  }
  return { mode,threshold,setThreshold,overview,snapshot,key,refresh };
}
