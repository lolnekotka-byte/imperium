import { createServer } from 'node:http';
import { createReadStream, statSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, timingSafeEqual, randomBytes, randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pairs, expiries, customExpiry, allowedExpiry, marketProvider, snapshot, liveWindow, FeedError } from './market.mjs';
import { analyze, confirmationWindow, entryLeadMs } from './static/strategy.mjs';
import { quickEntryLead } from './static/quick-start.mjs';
import { quickAssets, scanQuickMarket } from './quick-market.mjs';
import { wheelIsOpen, wheelStop } from './static/wheel.mjs';
import { openAccessDatabase } from './access-store.mjs';
import { createTradeFlow } from './trade-flow.mjs';

const base = fileURLToPath(new URL('./static/', import.meta.url));
const customEffects = Object.fromEntries(['start','win'].map(name => [name, existsSync(resolve(base,'media',name + '.mp3'))]));
const token = process.env.TELEGRAM_BOT_TOKEN;
const wheelAdmins = new Set((process.env.WHEEL_ADMIN_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
const inviteAdmins = new Set((process.env.INVITE_ADMIN_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
const botUsername = (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');
const inviteLifetime = 7 * 24 * 60 * 60 * 1000;
const publicURL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
if (process.env.RENDER_EXTERNAL_URL && !token) throw new Error('Set TELEGRAM_BOT_TOKEN in Render.');
const render = Boolean(process.env.RENDER_EXTERNAL_URL);
const dbPath = resolve(process.env.WHEEL_DB ||
  (render && existsSync('/var/data') ? '/var/data/wheel.sqlite' : 'data/wheel.sqlite'));
let db;
let accessDb;
let tradeFlow;
if (token) {
  if (render && !process.env.WHEEL_DB && !existsSync('/var/data')) {
    console.warn('No persistent disk detected at /var/data. Mount the Render disk and configure WHEEL_DB to keep access across deploys.');
  }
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
    CREATE TABLE IF NOT EXISTS active_signals(
      user_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, payload TEXT NOT NULL
    );
  `);
  accessDb = openAccessDatabase(dbPath,db);
  tradeFlow = createTradeFlow(db);
}
const allowed = new Set((process.env.ALLOWED_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
let quickScan;

function currentSignal(id, now) {
  if (!id) return null;
  const row = db.prepare('SELECT payload FROM active_signals WHERE user_id=? AND expires_at>?').get(id,now);
  return row ? JSON.parse(row.payload) : null;
}

function matchesSignal(signal, { pair, quick, expiry }, now) {
  return Boolean(signal && signal.entryAt % 60000 === 0 && signal.entryAt - now >= entryLeadMs &&
    Boolean(signal.quick) === quick &&
    (quick || (signal.pair === pair && signal.expiresAt - signal.entryAt === expiry * 1000)));
}

function shareSignal(id, result, selection) {
  const now = Date.now();
  const existing = currentSignal(id,now);
  if (matchesSignal(existing,selection,now)) return { ...existing, reused:true, serverNow:now };
  if (result.state === 'signal' && (result.entryAt % 60000 !== 0 || now >= result.entryAt)) {
    return {state:'no_signal',message:'Окно входа прошло. Запустите новый анализ.',serverNow:now};
  }
  if (!id || result.state !== 'signal') return { ...result, serverNow:now };
  const signal = { ...result, pair:selection.pair, quick:selection.quick, signalId:randomBytes(16).toString('hex') };
  db.prepare(`
    INSERT INTO active_signals(user_id,expires_at,payload) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET expires_at=excluded.expires_at,payload=excluded.payload
  `).run(id,signal.expiresAt,JSON.stringify(signal));
  return { ...signal, serverNow:now };
}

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
    accessDb.prepare('SELECT 1 FROM app_members WHERE user_id=?').get(id)));
}
function redeemInvite({id, startParam}) {
  if (hasAccess(id)) return true;
  if (!/^invite_[A-Za-z0-9_-]{32}$/.test(startParam || '')) return false;
  accessDb.exec('BEGIN IMMEDIATE');
  try {
    const { changes } = accessDb.prepare(`
      UPDATE app_invites SET redeemed_by=?
      WHERE code_hash=? AND redeemed_by IS NULL AND expires_at>?
        AND (recipient_id IS NULL OR recipient_id=?)
    `).run(id, promoHash(startParam), Date.now(), id);
    if (changes) accessDb.prepare('INSERT OR IGNORE INTO app_members VALUES (?)').run(id);
    const access = changes > 0 || hasAccess(id);
    accessDb.exec('COMMIT');
    return access;
  } catch (error) {
    accessDb.exec('ROLLBACK');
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

function analysisResponse(res,id,scanId,pair,expiry) {
  return {
    valid:() => scanId === undefined || Boolean(id && tradeFlow.accepts(id,scanId,pair,expiry)),
    conflict:() => json(res,{error:'Не удалось обработать запрос.'},409),
    result:result => {
      if (id && scanId) tradeFlow.analysis(id,scanId,result,Date.now());
      return json(res,result);
    }
  };
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/healthz') return json(res, { ok:true });
  const account = pathname.startsWith('/api/') ? user(req) : null;
  const id = account?.id;
  if (pathname === '/api/access/redeem' && req.method === 'POST') {
    if (!account) return json(res, { error:'Откройте приглашение в Telegram.' }, 401);
    if (!redeemInvite(account)) {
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
    const { recipientId } = (await body(req)) || {};
    if (recipientId !== undefined && !validTelegramId(recipientId)) {
      return json(res, { error:'Введите числовой Telegram ID.' }, 400);
    }
    if (pathname === '/api/access/admin/create') {
      if (!/^[A-Za-z0-9_]{5,32}$/.test(botUsername)) {
        return json(res, { error:'Укажите TELEGRAM_BOT_USERNAME в настройках сервера.' }, 503);
      }
      const code = 'invite_' + randomBytes(24).toString('base64url');
      accessDb.prepare('INSERT INTO app_invites (code_hash, recipient_id, expires_at) VALUES (?,?,?)')
        .run(promoHash(code), recipientId ?? null, Date.now() + inviteLifetime);
      return json(res, { link:'https://t.me/' + botUsername + '?startapp=' + code }, 201);
    }
    if (pathname === '/api/access/admin/revoke') {
      if (!recipientId) return json(res, { error:'Введите числовой Telegram ID.' }, 400);
      if (allowed.has(recipientId) || isAdmin(recipientId)) {
        return json(res, { error:'Этот доступ задан в настройках сервера.' }, 409);
      }
      accessDb.prepare('DELETE FROM app_members WHERE user_id=?').run(recipientId);
      return json(res, { ok:true });
    }
  }
  if (pathname === '/api/config' && req.method === 'GET') return json(res, {
    pairs, expiries, customExpiry, quickPairs:quickAssets, wheelEnabled:Boolean(db), wheelAdmin:isAdmin(id),
    inviteAdmin:isAdmin(id),
    serverNow:Date.now(), customEffects,
    demoAllowed: !token && process.env.ALLOW_DEMO === '1'
  });
  if (pathname === '/api/trade-flow' && ['GET','POST'].includes(req.method)) {
    if (!id) return json(res, { error:'Откройте Mini App в Telegram.' }, 401);
    const input = req.method === 'POST' ? await body(req) : undefined;
    const serverNow = Date.now();
    const signal = currentSignal(id,serverNow);
    if (req.method === 'POST' && !tradeFlow.publish(id,input,signal,serverNow)) {
      return json(res,{error:'Не удалось обработать запрос.'},409);
    }
    return json(res,{flow:tradeFlow.publicState(id,serverNow),signal,serverNow});
  }
  if (pathname === '/api/signal/current' && req.method === 'GET') {
    if (!id) return json(res, { error:'Откройте Mini App в Telegram.' }, 401);
    const serverNow = Date.now();
    return json(res, { signal:currentSignal(id,serverNow), serverNow });
  }
  if (pathname === '/api/quick-start' && req.method === 'POST') {
    const { scanId } = (await body(req)) || {};
    const respond = analysisResponse(res,id,scanId,null,60);
    if (!respond.valid()) return respond.conflict();
    const now = Date.now();
    const existing = currentSignal(id,now);
    if (matchesSignal(existing,{quick:true},now)) return respond.result({ ...existing, reused:true, serverNow:now });
    if (!quickScan || Date.now() >= quickScan.until) {
      const scan = { until:Infinity };
      scan.pending = scanQuickMarket().then(result => {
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
    let result;
    try {
      result = await quickScan.pending;
    } catch (error) {
      if (scanId === undefined) throw error;
      if (!respond.valid()) return respond.conflict();
      return respond.result({state:'market_unavailable',message:'Не удалось обработать запрос.'});
    }
    if (!respond.valid()) return respond.conflict();
    return respond.result(shareSignal(id,result,{pair:result.pair,quick:true}));
  }
  if (pathname === '/api/analyze' && req.method === 'POST') {
    const { pair, expiry, confirmAt, scanId } = (await body(req)) || {};
    if (!pairs.some(item => item.id === pair) || !allowedExpiry(expiry)) {
      return json(res, { error:'Проверьте пару и время торговли.' }, 400);
    }
    const respond = analysisResponse(res,id,scanId,pair,expiry);
    if (!respond.valid()) return respond.conflict();
    const now = Date.now();
    const existing = currentSignal(id,now);
    if (matchesSignal(existing,{pair,quick:false,expiry},now)) {
      return respond.result({ ...existing, reused:true, serverNow:now });
    }
    if (confirmAt !== undefined && (!Number.isInteger(confirmAt) || confirmAt % 300000 !== 0 ||
        confirmAt < now - confirmationWindow || confirmAt > now + 60000)) {
      return respond.result({ state:'no_signal', message:'Время подтверждения M5 истекло. Запустите новый анализ.' });
    }
    if (confirmAt > now) return respond.result({ state:'waiting_for_close', confirmAt, serverNow:now });
    try {
      const data = liveWindow(await snapshot(pair, confirmAt !== undefined));
      if (!respond.valid()) return respond.conflict();
      const serverNow = Date.now();
      const result = analyze(data, serverNow, confirmAt, { expirySeconds:expiry });
      const analysisMs = serverNow - now;
      const quoteAgeMs = data.forming ? serverNow - data.forming.observedAt : null;
      if (process.env.MARKET_AUDIT_LOG === '1') {
        console.log(JSON.stringify({ event:'market_analysis', pair, marketProvider, expirySeconds:expiry, serverNow, analysisMs, quoteAgeMs, ...result }));
      }
      return respond.result(shareSignal(id,{...result,analysisMs,quoteAgeMs},{pair,quick:false,expiry}));
    } catch (error) {
      if (!(error instanceof FeedError)) throw error;
      if (!respond.valid()) return respond.conflict();
      return respond.result(shareSignal(id,{state:'market_unavailable',message:error.message},{pair,quick:false,expiry}));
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
      const reply = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
        method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(8000),
        body:JSON.stringify({ chat_id:message.chat.id, text:'Imperium Market Trade',
          reply_markup:{ inline_keyboard:[[{ text:'Открыть Imperium', web_app:{url:publicURL} }]] } })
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
