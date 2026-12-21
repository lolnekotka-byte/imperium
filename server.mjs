import { createServer } from 'node:http';
import { createReadStream, statSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, timingSafeEqual, randomBytes, randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pairs, expiries, customExpiry, allowedExpiry, marketProvider, snapshot, liveWindow, FeedError } from './market.mjs';
import { analyze, confirmationWindow } from './static/strategy.mjs';
import { quickEntryLead } from './static/quick-start.mjs';
import { quickAssets, scanQuickMarket } from './quick-market.mjs';
import { canTrade, isWeekend, weekendMessage } from './static/market-hours.mjs';
import { wheelIsOpen, wheelStop } from './static/wheel.mjs';
import { createPayoutMonitor, payoutUnavailable } from './payouts.mjs';
import { createJournal } from './trading-journal.mjs';
import { detectLocale, loadMessages, translate } from './static/i18n.mjs';

const base = fileURLToPath(new URL('./static/', import.meta.url));
const customEffects = Object.fromEntries(['start','win'].map(name => [name, existsSync(resolve(base,'media',name + '.mp3'))]));
const token = process.env.TELEGRAM_BOT_TOKEN;
const wheelAdmins = new Set((process.env.WHEEL_ADMIN_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
const inviteAdmins = new Set((process.env.INVITE_ADMIN_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
const botUsername = (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');
const inviteLifetime = 7 * 24 * 60 * 60 * 1000;
const publicURL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
if (process.env.RENDER_EXTERNAL_URL && !token) throw new Error('Set TELEGRAM_BOT_TOKEN in Render.');
const dbPath = process.env.WHEEL_DB || resolve('data/wheel.sqlite');
let db;
if (token) {
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS attempts(user_id TEXT PRIMARY KEY, remaining INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wheel_spins(user_id TEXT PRIMARY KEY, total INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wheel_promos(
      code_hash TEXT PRIMARY KEY, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      redeemed_by TEXT, redeemed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS app_invites(
      code_hash TEXT PRIMARY KEY, recipient_id TEXT, expires_at INTEGER NOT NULL, redeemed_by TEXT
    );
    CREATE TABLE IF NOT EXISTS app_members(user_id TEXT PRIMARY KEY);
  `);
}
const allowed = new Set((process.env.ALLOWED_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
const journal = db && createJournal(db);
const payouts = db && createPayoutMonitor(db,pairs);
const enforcePayouts = payouts?.mode === 'enforce';
const quotesConfigured = marketProvider === 'otcfeed' && Boolean(process.env.OTCFEED_API_KEY);
const quoteUnavailable = 'Свежие рыночные котировки не подключены.';
let quickScan;

const unavailable = (res,message = payoutUnavailable) =>
  json(res, { state:'market_unavailable',message,serverNow:Date.now() });

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function equal(left, right) {
  const a = Buffer.from(left || '');
  const b = Buffer.from(right || '');
  return a.length === b.length && timingSafeEqual(a, b);
}
function user(req) {
  if (!token) return null;
  const params = new URLSearchParams(req.headers['x-telegram-init-data'] || '');
  const hash = params.get('hash');
  params.delete('hash');
  params.sort();
  const data = [...params].map(([key, value]) => key + '=' + value).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(data).digest('hex');
  const age = Date.now() / 1000 - Number(params.get('auth_date'));
  if (!equal(hash, expected) || !Number.isFinite(age) || age > 86400 || age < -60) return null;
  try {
    const id = String(JSON.parse(params.get('user')).id);
    if (!validTelegramId(id)) return null;
    return { id, startParam:params.get('start_param') };
  } catch { return null; }
}
function validTelegramId(id) {
  return typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id);
}
function isAdmin(id) {
  return inviteAdmins.has(id) || wheelAdmins.has(id);
}
function hasAccess(id) {
  return Boolean(id && (allowed.has(id) || isAdmin(id) ||
    db.prepare('SELECT 1 FROM app_members WHERE user_id=?').get(id)));
}
function redeemInvite(id, code) {
  if (hasAccess(id)) return true;
  if (typeof code !== 'string' || !/^invite_[A-Za-z0-9_-]{32}$/.test(code)) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const { changes } = db.prepare(`
      UPDATE app_invites SET redeemed_by=?
      WHERE code_hash=? AND redeemed_by IS NULL AND expires_at>?
        AND (recipient_id IS NULL OR recipient_id=?)
    `).run(id, promoHash(code), Date.now(), id);
    if (changes) db.prepare('INSERT OR IGNORE INTO app_members VALUES (?)').run(id);
    const access = changes > 0 || hasAccess(id);
    db.exec('COMMIT');
    return access;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
async function body(req) {
  let chunks = '';
  for await (const chunk of req) {
    chunks += chunk;
    if (chunks.length > 16384) throw new Error('body too large');
  }
  return JSON.parse(chunks || '{}');
}
function wheelAction(path, id, code) {
  const found = () => db.prepare('SELECT remaining FROM attempts WHERE user_id=?').get(id)?.remaining ?? 0;
  if (path === '/api/wheel/status') return { remaining:found() };
  if (path === '/api/wheel/admin/promos') {
    const promo = randomBytes(12).toString('hex').toUpperCase().match(/.{6}/g).join('-');
    db.prepare('INSERT INTO wheel_promos(code_hash, created_by, created_at) VALUES (?,?,?)')
      .run(promoHash(promo), id, Date.now());
    return { code:promo };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const remaining = found();
    const result = path === '/api/wheel/redeem' ? redeemPromo(id, code, remaining) : spinWheel(id, remaining);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
const promoHash = code => createHash('sha256').update(code).digest('hex');
function redeemPromo(id, code, remaining) {
  if (remaining) return { error:'Сначала используйте доступный прокрут.' };
  const { changes } = db.prepare(`
    UPDATE wheel_promos SET redeemed_by=?, redeemed_at=?
    WHERE code_hash=? AND redeemed_by IS NULL
  `).run(id, Date.now(), promoHash(code));
  if (!changes) return { error:'Код недействителен или уже использован.' };
  db.prepare('INSERT INTO attempts VALUES (?,1) ON CONFLICT(user_id) DO UPDATE SET remaining=1').run(id);
  return { remaining:1 };
}
function spinWheel(id, remaining) {
  if (!remaining) return { error:'Нет доступных прокрутов.' };
  const { total } = db.prepare(`
    INSERT INTO wheel_spins VALUES (?,1) ON CONFLICT(user_id) DO UPDATE SET total=total+1 RETURNING total
  `).get(id);
  const stop = wheelStop(total, randomInt);
  const balance = remaining + Number(stop.result === 'retry') - 1;
  db.prepare('UPDATE attempts SET remaining=? WHERE user_id=?').run(balance, id);
  return { ...stop, remaining:balance };
}
const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.woff2':'font/woff2', '.png':'image/png', '.mp4':'video/mp4', '.mp3':'audio/mpeg' };

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/healthz') return json(res, { ok:true });
  const account = pathname.startsWith('/api/') ? user(req) : null;
  const id = account?.id;
  if (pathname === '/api/access/redeem' && req.method === 'POST') {
    if (!account) return json(res, { error:'Откройте приглашение в Telegram.' }, 401);
    const { code } = (await body(req)) || {};
    if (!redeemInvite(id, code ?? account.startParam)) {
      return json(res, { error:'Приглашение использовано, просрочено или выдано другому аккаунту.' }, 403);
    }
    return json(res, { ok:true });
  }
  if (token && pathname.startsWith('/api/') && !hasAccess(id)) {
    if (id) {
      return json(res, {
        accessRequired:true,
        error:'Попросите администратора прислать приглашение. Ваш Telegram ID: ' + id
      }, 403);
    }
    const error = req.headers['x-telegram-init-data']
      ? 'Сервер не подтвердил вход через Telegram. Закройте приложение и откройте его снова из профиля бота.'
      : 'Откройте Mini App из профиля бота в Telegram.';
    return json(res, { error }, 401);
  }
  if (pathname.startsWith('/api/access/admin/') && req.method === 'POST') {
    if (!isAdmin(id)) return json(res, { error:'Доступно только администратору.' }, 403);
    const payload = await body(req);
    const recipientId = typeof payload?.recipientId === 'string'
      ? payload.recipientId.trim() || undefined : payload?.recipientId ?? undefined;
    if (recipientId !== undefined && !validTelegramId(recipientId)) {
      return json(res, { error:'Введите числовой Telegram ID.' }, 400);
    }
    if (pathname === '/api/access/admin/create') {
      if (!/^[A-Za-z0-9_]{5,32}$/.test(botUsername)) {
        return json(res, { error:'Укажите TELEGRAM_BOT_USERNAME в настройках сервера.' }, 503);
      }
      const code = 'invite_' + randomBytes(24).toString('base64url');
      db.prepare('INSERT INTO app_invites (code_hash, recipient_id, expires_at) VALUES (?,?,?)')
        .run(promoHash(code), recipientId ?? null, Date.now() + inviteLifetime);
      return json(res, { link:'https://t.me/' + botUsername + '?startapp=' + code }, 201);
    }
    if (pathname === '/api/access/admin/revoke') {
      if (!recipientId) return json(res, { error:'Введите числовой Telegram ID.' }, 400);
      if (allowed.has(recipientId) || isAdmin(recipientId)) {
        return json(res, { error:'Этот доступ задан в настройках сервера.' }, 409);
      }
      db.prepare('DELETE FROM app_members WHERE user_id=?').run(recipientId);
      return json(res, { ok:true });
    }
  }
  if (pathname === '/api/config' && req.method === 'GET') return json(res, {
    pairs, expiries, customExpiry, quickPairs:quickAssets, wheelEnabled:Boolean(db), wheelAdmin:isAdmin(id),
    inviteAdmin:isAdmin(id), journalEnabled:Boolean(journal), payoutEnforced:enforcePayouts, quotesConfigured,
    serverNow:Date.now(), customEffects,
    demoAllowed: !token && process.env.ALLOW_DEMO === '1'
  });
  if (pathname === '/api/payouts' && req.method === 'GET') {
    const expiry = Number(new URL(req.url,'http://localhost').searchParams.get('expiry') ?? 60);
    const now = Date.now();
    const snapshot = payouts?.snapshot(now) ?? new Map();
    const quotes = pairs.flatMap(asset => {
      const quote = snapshot.get(payouts?.key(asset.id,expiry));
      return quote ? [[asset.id,quote]] : [];
    });
    return json(res, { minimum:payouts?.threshold() ?? 85, payouts:Object.fromEntries(quotes), serverNow:now });
  }
  if (pathname === '/api/payouts/admin' && payouts) {
    if (!isAdmin(id)) return json(res,{error:'Доступно только администратору.'},403);
    if (req.method === 'GET') return json(res,payouts.overview());
    if (req.method === 'POST') {
      const { threshold } = (await body(req)) || {};
      const result = payouts.setThreshold(threshold);
      if (result.ok) quickScan = undefined;
      return json(res,result,result.error ? 400 : 200);
    }
  }
  if (journal && pathname.startsWith('/api/journal/')) {
    if (pathname === '/api/journal/current' && req.method === 'GET') {
      const signal = journal.current(id)?.signal;
      const payout = enforcePayouts && signal
        ? payouts.snapshot().get(payouts.key(signal.pair,signal.expiry))?.percent ?? null : null;
      return json(res,{signal:signal ? {...signal,payout} : null,serverNow:Date.now()});
    }
    if (pathname === '/api/journal/overview' && req.method === 'GET') {
      const month = new URL(req.url,'http://localhost').searchParams.get('month');
      return json(res,journal.overview(id,month,Date.now()));
    }
    if (req.method === 'POST') {
      const handler = {
        '/api/journal/risk':journal.saveRisk,
        '/api/journal/plan':journal.savePlan,
        '/api/journal/outcome':journal.record
      }[pathname];
      if (handler) {
        const result = handler(id,await body(req),Date.now());
        return json(res,result,result.error ? 400 : 200);
      }
    }
  }
  if (req.method === 'POST' && (pathname === '/api/quick-start' || pathname === '/api/analyze')) {
    const input = (await body(req)) || {};
    if (!quotesConfigured) return unavailable(res,quoteUnavailable);
    const quick = pathname === '/api/quick-start';
    let previous;
    if (input.previous !== undefined) {
      if (!journal) return unavailable(res,'Следующий сигнал пока недоступен.');
      const check = journal.continuation(id,input.previous,Date.now());
      if (check.error) return unavailable(res,check.error);
      previous = check.previous;
    }
    const risk = journal?.riskCheck(id,previous,Date.now());
    if (risk?.error) return unavailable(res,risk.error);
    const expiry = quick ? 60 :
      previous ? (previous.expires_at - previous.entry_at) / 1000 : input.expiry;
    const intent = JSON.stringify([quick,quick || previous ? null : input.pair,expiry,previous?.signal_id ?? null,input.switchAsset===true]);
    const minimum = enforcePayouts ? payouts.threshold() : null;
    const payoutRows = enforcePayouts ? payouts.snapshot() : null;
    const eligible = pair => !enforcePayouts || (payoutRows.get(payouts.key(pair,expiry))?.percent ?? -1) >= minimum;
    const existing = journal?.current(id);
    if (existing?.intent === intent && existing.signal.expiresAt > Date.now() &&
        canTrade(existing.signal.pair,Date.now()) && eligible(existing.signal.pair)) {
      const payout = payoutRows?.get(payouts.key(existing.signal.pair,expiry))?.percent ?? null;
      return json(res,{...existing.signal,payout,reused:true,serverNow:Date.now()});
    }
    const finish = async (pair,result) => {
      if (result.state !== 'signal') return json(res,{...result,serverNow:Date.now()});
      const now = Date.now();
      const quote = enforcePayouts ? payouts.snapshot(now).get(payouts.key(pair,expiry)) : null;
      if (now >= result.entryUntil) return unavailable(res,'Окно входа уже прошло.');
      if (enforcePayouts && (!quote || quote.percent < payouts.threshold())) return unavailable(res);
      if (!canTrade(pair,now) || !canTrade(pair,result.entryAt)) return unavailable(res,weekendMessage);
      const currentPrevious = previous && journal.continuation(id,input.previous,now).previous;
      const latest = journal?.riskCheck(id,currentPrevious,now);
      if (latest?.error) return unavailable(res,latest.error);
      const issued = journal ? journal.issue(id,pair,result,quote?.percent ?? null,latest.step,intent,quick,now) : {...result,pair};
      if (issued.pair !== pair) {
        const updated = enforcePayouts ? payouts.snapshot().get(payouts.key(issued.pair,expiry)) : null;
        if (!canTrade(issued.pair,now) || (enforcePayouts && (!updated || updated.percent < payouts.threshold()))) return unavailable(res);
        issued.payout = updated?.percent ?? null;
      }
      return json(res,{...issued,serverNow:now});
    };
    if (pathname === '/api/quick-start') {
      if (previous) {
        const after = await scanQuickMarket(pair =>
          eligible(pair) && (input.switchAsset === true ? pair !== previous.pair : pair === previous.pair));
        return finish(after.pair,after);
      }
      const now = Date.now();
      const weekend = isWeekend(now);
      if (!quickScan || quickScan.weekend !== weekend || now >= quickScan.until) {
        const scan = { until:Infinity, weekend };
        scan.pending = scanQuickMarket(eligible).then(result => {
          scan.until = result.state === 'signal'
            ? Math.min(result.entryAt - quickEntryLead, result.decidedAt + 5000 - result.quoteAgeMs)
            : Date.now() + 1000;
          return result;
        }, error => {
          scan.until = Date.now();
          throw error;
        });
        quickScan = scan;
      }
      const result = await quickScan.pending;
      return finish(result.pair,result);
    }
    const { confirmAt } = input;
    const options = input.switchAsset === true && previous
      ? pairs.filter(asset => asset.id !== previous.pair && canTrade(asset.id,Date.now()) && eligible(asset.id))
      : [];
    const pair = previous
      ? (input.switchAsset === true
        ? (confirmAt === undefined ? options[0]?.id : options.find(asset => asset.id === input.pair)?.id)
        : previous.pair)
      : input.pair;
    if (!pair && input.switchAsset === true) return unavailable(res,'Другой актив пока недоступен.');
    if (!pairs.some(item => item.id === pair) || !allowedExpiry(expiry)) {
      return json(res, { error:'Проверьте пару и время торговли.' }, 400);
    }
    const now = Date.now();
    if (!canTrade(pair,now)) {
      return json(res, { state:'market_unavailable', message:weekendMessage, serverNow:now });
    }
    if (!eligible(pair)) return unavailable(res,'Нет подтверждённой выплаты от '+minimum+'% для этого актива и срока.');
    if (confirmAt !== undefined && (!Number.isInteger(confirmAt) || confirmAt % 300000 !== 0 ||
        confirmAt < now - confirmationWindow || confirmAt > now + 60000)) {
      return json(res, { state:'no_signal', message:'Время подтверждения M5 истекло. Запустите новый анализ.' });
    }
    if (confirmAt > now) return json(res, { state:'waiting_for_close', pair, confirmAt, serverNow:now });
    try {
      const data = liveWindow(await snapshot(pair, confirmAt !== undefined));
      const serverNow = Date.now();
      const result = analyze(data, serverNow, confirmAt, { expirySeconds:expiry });
      if (!canTrade(pair,serverNow) ||
          (result.state === 'signal' && !canTrade(pair,result.entryAt))) {
        return json(res, { state:'market_unavailable', message:weekendMessage, serverNow });
      }
      const analysisMs = serverNow - now;
      const quoteAgeMs = data.forming ? serverNow - data.forming.observedAt : null;
      if (process.env.MARKET_AUDIT_LOG === '1') {
        console.log(JSON.stringify({ event:'market_analysis', pair, marketProvider, expirySeconds:expiry, serverNow, analysisMs, quoteAgeMs, ...result }));
      }
      return finish(pair,{ ...result,pair,analysisMs,quoteAgeMs });
    } catch (error) {
      if (!(error instanceof FeedError)) throw error;
      return json(res, { state:'market_unavailable', message:error.message });
    }
  }
  if (pathname.startsWith('/api/wheel/') && ['GET','POST'].includes(req.method)) {
    if (!db) return json(res, { error:'Колесо доступно в Telegram.' }, 503);
    if (!wheelIsOpen(Date.now())) return json(res, { error:'Новогоднее колесо сейчас закрыто.' }, 410);
    if (pathname === '/api/wheel/status' && req.method === 'GET') return json(res, wheelAction(pathname,id));
    if (pathname === '/api/wheel/admin/promos' && req.method === 'POST') {
      if (!isAdmin(id)) return json(res, { error:'Доступно только администратору.' }, 403);
      return json(res, wheelAction(pathname,id), 201);
    }
    if (pathname === '/api/wheel/spin' && req.method === 'POST') {
      const result = wheelAction(pathname,id);
      return json(res,result,result.error ? 400 : 200);
    }
    if (pathname === '/api/wheel/redeem' && req.method === 'POST') {
      const payload = await body(req);
      const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
      if (!/^[A-F0-9]{6}(?:-[A-F0-9]{6}){3}$/.test(code)) {
        return json(res, { error:'Проверьте формат промокода.' }, 400);
      }
      if (!wheelIsOpen(Date.now())) return json(res, { error:'Новогоднее колесо сейчас закрыто.' }, 410);
      const result = wheelAction(pathname,id,code);
      return json(res,result,result.error ? 400 : 200);
    }
  }
  if (pathname === '/telegram/webhook' && req.method === 'POST') {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!token || !publicURL || !secret || !equal(req.headers['x-telegram-bot-api-secret-token'],secret)) {
      return json(res, { error:'Forbidden' }, 403);
    }
    const { message } = await body(req);
    if (message?.chat?.type === 'private' && /^\/start(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
      const locale = detectLocale([message.from?.language_code]);
      const messages = await loadMessages(locale).catch(() => ({}));
      const reply = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
        method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(8000),
        body:JSON.stringify({ chat_id:message.chat.id, text:'Imperium Market Trade',
          reply_markup:{ inline_keyboard:[[{ text:translate(messages,'Открыть Imperium'), web_app:{url:publicURL} }]] } })
      });
      if (!reply.ok) return json(res,{ok:false},502);
    }
    return json(res,{ok:true});
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res,{error:'Not found'},404);
  const path = resolve(base, pathname === '/' ? 'index.html' : '.' + decodeURIComponent(pathname));
  const type = mime[extname(path)];
  if (!path.startsWith(resolve(base) + sep) || !type) return json(res,{error:'Not found'},404);
  let info;
  try { info = statSync(path); } catch { return json(res,{error:'Not found'},404); }
  if (!info.isFile()) return json(res,{error:'Not found'},404);
  const headers = { 'Content-Type':type, 'Content-Length':info.size, 'X-Content-Type-Options':'nosniff',
    'Cache-Control': path.includes(sep + 'media' + sep) ? 'public, max-age=3600' : 'no-cache' };
  if (req.method === 'HEAD') { res.writeHead(200,headers); return res.end(); }
  if (extname(path) === '.mp4' || extname(path) === '.mp3') {
    headers['Accept-Ranges'] = 'bytes';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0,info.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]),info.size - 1) : info.size - 1;
      if (start <= end && start < info.size) {
        res.writeHead(206,{...headers,'Content-Range':'bytes ' + start + '-' + end + '/' + info.size,
          'Content-Length':end - start + 1});
        return createReadStream(path,{start,end}).pipe(res);
      }
      res.writeHead(416,{'Content-Range':'bytes */' + info.size});
      return res.end();
    }
  }
  res.writeHead(200,headers);
  createReadStream(path).pipe(res);
}
createServer((req,res) => handle(req,res).catch(() => {
  if (!res.headersSent) json(res,{error:'Не удалось обработать запрос.'},500);
  else res.end();
})).listen(Number(process.env.PORT || 3000),'0.0.0.0');
