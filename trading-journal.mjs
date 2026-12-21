import { randomUUID } from 'node:crypto';
import { marketDate } from './static/market-hours.mjs';
import { stakeAtStep } from './static/risk-sizing.mjs';

export const nextSignalDelay = 15_000;
const outcomes = new Set(['win','loss','refund','skip']);
const maxMoney = 100_000_000_000;
const positiveMoney = value => Number.isSafeInteger(value) && value > 0 && value <= maxMoney;
const monthPattern = /^20\d{2}-(?:0[1-9]|1[0-2])$/;

export function createJournal(db) {
  const tradeLogSchema = `CREATE TABLE IF NOT EXISTS trade_log(
    user_id TEXT NOT NULL, signal_id TEXT NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL,
    entry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, trade_day TEXT NOT NULL,
    payout REAL, risk_step INTEGER NOT NULL, outcome TEXT, stake INTEGER, net INTEGER,
    PRIMARY KEY(user_id,signal_id), UNIQUE(user_id,pair,entry_at,expires_at)
  );`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS trade_risk(user_id TEXT PRIMARY KEY, settings TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS trade_plans(
      user_id TEXT NOT NULL, month TEXT NOT NULL, settings TEXT NOT NULL, PRIMARY KEY(user_id,month)
    );
    CREATE TABLE IF NOT EXISTS trade_current(
      user_id TEXT PRIMARY KEY, intent TEXT NOT NULL, signal_id TEXT NOT NULL, signal TEXT NOT NULL
    );
    ${tradeLogSchema}
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA table_info(trade_log)').all().some(row=>row.name==='payout' && row.notnull)) {
      db.exec(`
        ALTER TABLE trade_log RENAME TO trade_log_previous;
        ${tradeLogSchema}
        INSERT INTO trade_log SELECT * FROM trade_log_previous;
        DROP TABLE trade_log_previous;
      `);
    }
    db.exec('CREATE INDEX IF NOT EXISTS trade_log_day ON trade_log(user_id,trade_day); COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const readRisk = id => JSON.parse(db.prepare('SELECT settings FROM trade_risk WHERE user_id=?').get(id)?.settings ?? 'null');
  const find = (id,signalId) => db.prepare('SELECT * FROM trade_log WHERE user_id=? AND signal_id=?').get(id,signalId);

  function continuation(id, signalId, now) {
    const previous = typeof signalId === 'string' && find(id,signalId);
    if (!previous || now < previous.entry_at + nextSignalDelay) return { error:'Следующий сигнал пока недоступен.' };
    return { previous };
  }

  function riskCheck(id, previous, now) {
    const risk = readRisk(id);
    if (previous?.outcome === 'loss' && !risk) return { error:'Настройте лимиты риска перед повтором после убытка.' };
    if (!risk) return { step:0 };
    const today = marketDate(now);
    const step = previous?.outcome === 'loss' && previous.trade_day === today ? previous.risk_step + 1 : 0;
    if (step > risk.maxCovers) return { error:'Достигнут предел повторов после убытка.' };
    const proposedStake = stakeAtStep(risk.firstStake,risk.multiplier ?? 100,step);
    const totals = db.prepare(`
      SELECT COALESCE(SUM(net),0) AS net,
        COALESCE(SUM(CASE WHEN trade_day=? AND outcome='loss' THEN -net ELSE 0 END),0) AS losses
      FROM trade_log WHERE user_id=? AND trade_day<=?
    `).get(today,id,today);
    if (totals.losses + proposedStake > risk.maxDailyLoss) return { error:'Следующая сделка превысит дневной лимит убытка.' };
    if (proposedStake > risk.deposit + totals.net) return { error:'Расчётный остаток баланса меньше размера следующей сделки.' };
    return { step };
  }

  function current(id) {
    const row = db.prepare(`
      SELECT c.intent,c.signal,l.outcome FROM trade_current c
      JOIN trade_log l ON l.user_id=c.user_id AND l.signal_id=c.signal_id WHERE c.user_id=?
    `).get(id);
    return row && { intent:row.intent, signal:{ ...JSON.parse(row.signal),outcome:row.outcome } };
  }

  function issue(id, pair, signal, payout, step, intent, quick, now) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = current(id);
      if (existing?.intent === intent && existing.signal.expiresAt > now) {
        db.exec('COMMIT');
        return { ...existing.signal,payout };
      }
      const saved = insertSignal(id,pair,signal,payout,step);
      const result = {...saved,quick,expiry:(saved.expiresAt-saved.entryAt)/1000};
      db.prepare(`
        INSERT INTO trade_current VALUES (?,?,?,?)
        ON CONFLICT(user_id) DO UPDATE SET intent=excluded.intent,signal_id=excluded.signal_id,signal=excluded.signal
      `).run(id,intent,result.signalId,JSON.stringify(result));
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function insertSignal(id, pair, signal, payout, step) {
    const signalId = randomUUID();
    const saved = db.prepare(`
      INSERT INTO trade_log(user_id,signal_id,pair,direction,entry_at,expires_at,trade_day,payout,risk_step)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,pair,entry_at,expires_at) DO NOTHING RETURNING signal_id
    `).get(id,signalId,pair,signal.direction,signal.entryAt,signal.expiresAt,marketDate(signal.expiresAt),payout,step);
    if (saved) return { ...signal, pair, payout, signalId };
    const original = db.prepare(`
      SELECT signal_id,direction,payout FROM trade_log WHERE user_id=? AND pair=? AND entry_at=? AND expires_at=?
    `).get(id,pair,signal.entryAt,signal.expiresAt);
    return { ...signal, pair, direction:original.direction, payout, signalId:original.signal_id };
  }

  function record(id, input, now) {
    const { signalId, outcome, stake, net } = input ?? {};
    const signal = typeof signalId === 'string' && find(id,signalId);
    if (!signal || !outcomes.has(outcome) || now < signal.expires_at) return { error:'Результат можно сохранить после окончания сделки.' };
    const values = {
      win: () => positiveMoney(stake) && positiveMoney(net),
      loss: () => positiveMoney(stake) && net === -stake,
      refund: () => positiveMoney(stake) && net === 0,
      skip: () => stake === 0 && net === 0
    };
    if (!values[outcome]()) return { error:'Проверьте сумму сделки и результат.' };
    const saved = db.prepare(`UPDATE trade_log SET outcome=?,stake=?,net=?
      WHERE user_id=? AND signal_id=? AND outcome IS NULL RETURNING signal_id`).get(outcome,stake,net,id,signalId);
    if (saved) return { ok:true };
    const existing = find(id,signalId);
    return existing.outcome === outcome && existing.stake === stake && existing.net === net
      ? { ok:true } : { error:'Результат уже сохранён.' };
  }

  function saveRisk(id, input) {
    const { deposit, firstStake, maxCovers, maxDailyLoss, dailyGoal, multiplier = 100 } = input ?? {};
    if (![deposit,firstStake,maxDailyLoss,dailyGoal].every(positiveMoney) || firstStake > deposit ||
        maxDailyLoss > deposit || !Number.isInteger(maxCovers) || maxCovers < 0 || maxCovers > 50 ||
        !Number.isInteger(multiplier) || multiplier < 100 || multiplier > 1000) {
      return { error:'Проверьте суммы, дневной лимит и число повторов от 0 до 50.' };
    }
    const settings = { deposit,firstStake,maxCovers,maxDailyLoss,dailyGoal,multiplier };
    db.prepare(`INSERT INTO trade_risk VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET settings=excluded.settings`)
      .run(id,JSON.stringify(settings));
    return { ok:true };
  }

  function savePlan(id, input) {
    const { month, deposit, goal, dates } = input ?? {};
    if (typeof month !== 'string' || !monthPattern.test(month) || !positiveMoney(deposit) ||
        !positiveMoney(goal) || !Array.isArray(dates) || dates.length < 1 || dates.length > 31) {
      return { error:'Укажите месяц, баланс, цель и торговые даты.' };
    }
    const days = new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0)).getUTCDate();
    if (dates.some(day => !Number.isInteger(day) || day < 1 || day > days)) return { error:'Проверьте торговые даты.' };
    const settings = { month,deposit,goal,dates:[...new Set(dates)].sort((a,b)=>a-b) };
    db.prepare(`INSERT INTO trade_plans VALUES (?,?,?) ON CONFLICT(user_id,month) DO UPDATE SET settings=excluded.settings`)
      .run(id,month,JSON.stringify(settings));
    return { ok:true };
  }

  function overview(id, month, now) {
    const key = monthPattern.test(month ?? '') ? month : marketDate(now).slice(0,7);
    const plan = JSON.parse(db.prepare('SELECT settings FROM trade_plans WHERE user_id=? AND month=?').get(id,key)?.settings ?? 'null');
    const risk = readRisk(id);
    const rows = db.prepare(`
      SELECT trade_day, outcome, net FROM trade_log
      WHERE user_id=? AND trade_day>=? AND trade_day<=? AND outcome IS NOT NULL
      ORDER BY expires_at,signal_id
    `).all(id,key+'-01',key+'-31');
    const days = {};
    const summary = { win:0,loss:0,refund:0,skip:0,net:0,drawdown:0 };
    let peak = plan?.deposit ?? risk?.deposit ?? 0;
    const initial = peak;
    for (const row of rows) {
      summary[row.outcome]++;
      summary.net += row.net;
      const balance = initial + summary.net;
      peak = Math.max(peak,balance);
      summary.drawdown = Math.max(summary.drawdown,peak-balance);
      const day = days[row.trade_day] ??= { count:0,net:0 };
      if (row.outcome !== 'skip') day.count++;
      day.net += row.net;
    }
    const history = db.prepare(`
      SELECT signal_id,pair,direction,entry_at,expires_at,payout,outcome,net FROM trade_log
      WHERE user_id=? AND trade_day>=? AND trade_day<=? ORDER BY entry_at DESC LIMIT 50
    `).all(id,key+'-01',key+'-31');
    return {month:key,risk,plan,summary,days,history,serverNow:now};
  }

  return { continuation,riskCheck,current,issue,record,saveRisk,savePlan,overview };
}
