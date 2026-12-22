import { allowedExpiry, pairs, expiries, customExpiry } from './market.mjs';

const screens = new Set(['home','mode','strategy-info','quick-info','setup','scan','result','faq','fortune']);
const categories = new Set(['forex','stocks','crypto','favorites']);
const assets = new Set(pairs.map(pair => pair.id));
const uuid = /^[0-9a-f-]{36}$/i;
const idleScan = 120_000;

function readSetup(input) {
  const draft = input && typeof input === 'object' ? input : {};
  const expiry = expiries.includes(Number(draft.expiry)) ? String(Number(draft.expiry)) :
    draft.expiry === 'custom' && customExpiry ? 'custom' : null;
  return {
    category:categories.has(draft.category) ? draft.category : 'forex',
    asset:assets.has(draft.asset) ? draft.asset : '',
    search:typeof draft.search === 'string' ? draft.search.slice(0,100) : '',
    sort:draft.sort === 'alpha' ? 'alpha' : 'popular',
    expiry,
    time:[24,59,59].map((max,index) => Math.min(max,Math.max(0,Math.floor(Number(draft.time?.[index]) || 0)))),
    favorites:Array.isArray(draft.favorites) ? [...new Set(draft.favorites.filter(id => assets.has(id)))] : []
  };
}

export function createTradeFlow(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trade_flow(
      user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL
    );
  `);
  const select = db.prepare('SELECT revision,payload FROM trade_flow WHERE user_id=?');
  const upsert = db.prepare(`
    INSERT INTO trade_flow(user_id,revision,payload) VALUES (?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET revision=trade_flow.revision+1,payload=excluded.payload
  `);
  const read = id => {
    if (!id) return null;
    const row = select.get(id);
    return row ? { ...JSON.parse(row.payload),revision:row.revision } : null;
  };
  const save = (id,value) => upsert.run(id,JSON.stringify(value));

  function publicState(id,now) {
    const flow = read(id);
    if (!flow) return null;
    if (flow.screen === 'scan' && flow.result && now >= flow.readyAt) {
      return {...flow,screen:'result'};
    }
    if (flow.screen === 'scan' && now - flow.startedAt > idleScan) {
      return {...flow,screen:flow.quick ? 'quick-info' : 'setup'};
    }
    const { result, ...visible } = flow;
    return flow.screen === 'result' ? {...visible,result} : visible;
  }

  function publish(id,input,signal,now) {
    if (!input || !screens.has(input.screen) || typeof input.origin !== 'string' || !uuid.test(input.origin)) return false;
    const flow = {screen:input.screen,origin:input.origin,setup:readSetup(input.setup)};
    if (flow.screen === 'scan') {
      if (typeof input.scanId !== 'string' || !uuid.test(input.scanId)) return false;
      flow.quick = input.quick === true;
      if (!flow.quick && (!assets.has(input.pair) || !allowedExpiry(input.expiry))) return false;
      Object.assign(flow,{scanId:input.scanId,pair:flow.quick ? null : input.pair,expiry:flow.quick ? 60 : input.expiry,startedAt:now});
    } else if (flow.screen === 'result') {
      const previous = publicState(id,now);
      if (input.outcome === 'win' || input.outcome === 'loss') {
        if (previous?.screen !== 'result' || previous.result?.state !== 'signal' ||
            previous.result.signalId !== input.signalId || now < previous.result.expiresAt) return false;
        Object.assign(flow,{result:previous.result,pair:previous.pair,quick:previous.quick,outcome:input.outcome});
      } else {
        if (!signal || signal.signalId !== input.signalId) return false;
        Object.assign(flow,{result:signal,pair:signal.pair,quick:signal.quick});
      }
    }
    save(id,flow);
    return true;
  }

  function accepts(id,scanId,pair,expiry) {
    const flow = read(id);
    return flow?.screen === 'scan' && !flow.result && flow.scanId === scanId &&
      flow.pair === pair && flow.expiry === expiry;
  }

  function analysis(id,scanId,result,now) {
    const flow = read(id);
    if (flow?.screen !== 'scan' || flow.scanId !== scanId || flow.result) return;
    if (result.state === 'waiting_for_close') {
      save(id,{...flow,confirmAt:result.confirmAt});
      return;
    }
    const showAnimation = !result.reused && now-flow.startedAt < 350 &&
      (result.state !== 'signal' || result.entryAt-now > 8000);
    save(id,{...flow,result,readyAt:showAnimation ? flow.startedAt+4000 : now});
  }

  return {publicState,publish,accepts,analysis};
}
