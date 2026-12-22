import { mountBackgroundMotion } from './background-motion.mjs';
import { mountSound } from './sound.mjs';
import { analyze } from './strategy.mjs';
import { selectQuickSignal } from './quick-start.mjs';
import { syntheticSnapshot } from './synthetic-market.mjs';
import { wheelIsOpen, wheelSectorAngle, wheelSectors, wheelStop } from './wheel.mjs';

const byId = id => document.getElementById(id);
const stage = byId('stage');
const sound = mountSound(byId('sound-toggle'));
mountBackgroundMotion(stage);
const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const demo = ['localhost','127.0.0.1','[::1]'].includes(location.hostname) &&
  new URLSearchParams(location.search).get('demo') === '1';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let config;
let screen = 'invite-gate';
let analysisBack = 'setup';
let run = 0;
let activeSignal;
let sharedSignal;
let lastSeenSignalId;
let syncingSignal = false;
let spinning = false;
let remaining = 0;
let demoCodeUsed = false;
let demoSpins = 0;
let holidayClockOffset = 0;
let wheelReady = false;
let rotation = 0;
let wheelResult = '';
const seconds = ms => Math.max(0, Math.ceil(ms / 1000));
const duration = value => [
  [Math.floor(value / 3600),'ч'],[Math.floor(value % 3600 / 60),'мин'],[value % 60,'с']
].filter(([part]) => part).map(([part,unit]) => part + ' ' + unit).join(' ');
const pad = value => String(value).padStart(2,'0');
function timeLeft(value) {
  const hours = Math.floor(value / 3600);
  const rest = pad(Math.floor(value % 3600 / 60)) + ':' + pad(value % 60);
  return hours ? pad(hours) + ':' + rest : rest;
}

async function request(path, data) {
  const response = await fetch(path, {
    method:data === undefined ? 'GET' : 'POST',
    signal:AbortSignal.timeout(10500),
    headers:{'Content-Type':'application/json','X-Telegram-Init-Data':tg?.initData || ''},
    body:data === undefined ? undefined : JSON.stringify(data)
  });
  const result = await response.json();
  if (result.accessRequired) {
    if (screen !== 'invite-gate') showInviteGate(result.error);
    throw Object.assign(new Error(result.error),{accessRequired:true});
  }
  if (!response.ok) throw new Error(result.error || 'Сервис временно недоступен.');
  return result;
}
function screenTo(next) {
  byId(screen).hidden = true;
  screen = next;
  stage.dataset.screen = next;
  byId(screen).hidden = false;
  byId('back').hidden = next === 'home' || next === 'invite-gate';
  updateHolidayEffects();
  byId('sound-toggle').hidden = next !== 'home';
  if (next === 'home' || next === 'invite-gate') tg?.BackButton?.hide();
  else tg?.BackButton?.show();
}
function showInviteGate(message) {
  run++;
  activeSignal = undefined;
  sharedSignal = undefined;
  byId('resume-signal').hidden = true;
  byId('invite-title').textContent = 'Вход по приглашению';
  byId('invite-gate-message').textContent = message;
  screenTo('invite-gate');
}
async function loadConfig() {
  try {
    return await request('/api/config');
  } catch (error) {
    if (!error.accessRequired) throw error;
    if (!new URLSearchParams(tg?.initData).has('start_param')) throw error;
    try {
      await request('/api/access/redeem',{});
    } catch (redeemError) {
      throw new Error(redeemError.message + ' ' + error.message);
    }
    return request('/api/config');
  }
}
function manageAccess(formId, action, inputId, onSuccess) {
  byId(formId).onsubmit = async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    const status = byId('invite-status');
    const recipientId = byId(inputId).value.trim();
    button.disabled = true;
    status.textContent = '';
    try {
      const result = await request('/api/access/admin/' + action,recipientId ? {recipientId} : {});
      onSuccess(result);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
manageAccess('invite-create','create','invite-recipient',({link}) => {
  byId('invite-link').value = link;
  byId('invite-result').hidden = false;
});
manageAccess('invite-revoke','revoke','invite-revoke-id',() => {
  byId('invite-status').textContent = 'Доступ по приглашению отозван.';
  byId('invite-revoke-id').value = '';
});
byId('invite-copy').onclick = async () => {
  const input = byId('invite-link');
  try {
    await navigator.clipboard.writeText(input.value);
    byId('invite-status').textContent = 'Ссылка скопирована.';
  } catch {
    input.focus();
    input.select();
    byId('invite-status').textContent = 'Скопируйте выделенную ссылку.';
  }
};
function goBack() {
  if (screen === 'invite-gate') return;
  run++;
  screenTo(({
    result:analysisBack, scan:analysisBack, setup:'strategy-info',
    'strategy-info':'mode', 'quick-info':'mode'
  })[screen] ?? 'home');
}
byId('back').onclick = goBack;
tg?.BackButton?.onClick(goBack);
byId('start').onclick = () => {
  void sound.play('start');
  screenTo('mode');
};
byId('strategy-start').onclick = () => screenTo('strategy-info');
byId('strategy-continue').onclick = () => screenTo('setup');
byId('strategy-back').onclick = goBack;
byId('quick-back').onclick = goBack;
byId('retry').onclick = goBack;
byId('faq-open').onclick = () => screenTo('faq');
byId('invites-open').onclick = () => screenTo('invites');
byId('fortune-open').onclick = () => {
  if (!wheelVisible()) return;
  screenTo('fortune');
  if (!spinning) initWheel();
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function demoSignal(pair, expiry, confirmAt) {
  const now = Date.now();
  if (pair === undefined) {
    const snapshots = config.quickPairs.map(pair => ({ pair, data:syntheticSnapshot(pair,now) }));
    return { ...selectQuickSignal(snapshots,now), serverNow:now };
  }
  return { ...analyze(syntheticSnapshot(pair,now,confirmAt !== undefined),now,confirmAt,{ expirySeconds:expiry }), serverNow:now };
}

async function runAnalysis(pair, expiry = 60) {
  const quick = pair === undefined;
  const thisRun = ++run;
  const label = quick ? 'По нейросети' : config.pairs.find(item => item.id === pair).label;
  analysisBack = quick ? 'mode' : 'setup';
  byId('retry').textContent = quick ? 'К выбору режима' : 'К выбору актива';
  activeSignal = undefined;
  byId('trade-details').hidden = false;
  byId('feedback').hidden = true;
  byId('scanned-pair').textContent = quick ? 'Сравниваем активы' : label;
  screenTo('scan');
  const startedAt = performance.now();
  let result;
  let clockOffset = 0;
  try {
    let confirmAt;
    do {
      if (demo && config.demoAllowed) result = demoSignal(pair,expiry,confirmAt);
      else if (quick) result = await request('/api/quick-start',{});
      else result = await request('/api/analyze',{pair,expiry,confirmAt});
      clockOffset = result.serverNow ? result.serverNow - Date.now() : 0;
      if (thisRun !== run) return;
      if (result.state === 'waiting_for_close') {
        confirmAt = result.confirmAt;
        byId('scanned-pair').textContent = label + ' · ждём закрытия M5';
        await delay(Math.max(1200, confirmAt - Date.now() - clockOffset + 200));
        if (thisRun !== run) return;
      }
    } while (result.state === 'waiting_for_close');
  } catch (error) { result = {state:'market_unavailable',message:error.message}; }
  const hasScanTime = result.state !== 'signal' || result.entryAt - Date.now() - clockOffset > 8000;
  if (!result.reused && hasScanTime && performance.now() - startedAt < 350) {
    await delay(Math.max(0,4000 - (performance.now() - startedAt)));
  }
  if (thisRun !== run) return;
  renderSignal(result,{pair,quick,clockOffset});
}

function renderSignal(result,{pair = result.pair,quick = false,clockOffset,restored = false}) {
  quick = result.quick ?? quick;
  analysisBack = quick ? 'mode' : 'setup';
  byId('retry').textContent = quick ? 'К выбору режима' : 'К выбору актива';
  byId('trade-details').hidden = false;
  byId('feedback').hidden = true;
  const asset = result.pair ?? pair;
  byId('pair-result').textContent = config.pairs.find(item => item.id === asset)?.label ??
    asset ?? (quick ? 'По нейросети' : 'Сигнал');
  const levelLabel = { level_breakout:'Пробой уровня', level_rejection:'Отбой от уровня' };
  byId('signal-message').textContent = result.message || (!demo && result.level !== undefined ?
    levelLabel[result.rule] + ' · ' + result.level : '');
  const patterns = byId('signal-patterns');
  patterns.hidden = demo || !result.patterns?.length;
  if (!patterns.hidden) {
    patterns.textContent = 'Паттерны M1 (' + result.patterns.length + '): ' +
      result.patterns.map(pattern => pattern.name).join(', ');
  }
  const deadline = restored || result.signalId ? result.expiresAt : result.entryUntil ?? result.entryAt;
  const isLate = result.state === 'signal' && Date.now() + clockOffset >= deadline;
  if (isLate) byId('signal-message').textContent = 'Окно входа прошло. Запустите новый анализ.';
  const ready = result.state === 'signal' && !isLate;
  byId('direction').hidden = !ready;
  byId('signal-shield').hidden = !ready;
  byId('timing').hidden = !ready;
  byId('outcomes').hidden = true;
  byId('signal').classList.toggle('signal-enter',ready);
  screenTo('result');
  if (!ready) return;
  if (!restored && !result.reused) void sound.play('reveal');
  byId('signal-shield').className = result.direction;
  byId('signal-arrow').textContent = result.direction === 'up' ? '↑' : '↓';
  byId('signal-direction').textContent = result.direction === 'up' ? 'На повышение' : 'На понижение';
  activeSignal = {...result,clockOffset};
  if (result.signalId) {
    lastSeenSignalId = result.signalId;
    sharedSignal = activeSignal;
    byId('resume-signal').hidden = false;
  }
  updateTimer();
}

async function syncSignal(open = false) {
  if (!config || !tg?.initData || document.hidden || syncingSignal ||
      (screen !== 'home' && screen !== 'result')) return;
  const previousScreen = screen;
  const revision = run;
  syncingSignal = true;
  try {
    const sentAt = Date.now();
    const { signal,serverNow } = await request('/api/signal/current');
    if (screen !== previousScreen || run !== revision) return;
    const clockOffset = serverNow - (sentAt + Date.now()) / 2;
    sharedSignal = signal ? {...signal,clockOffset} : undefined;
    byId('resume-signal').hidden = !sharedSignal;
    if (!signal) return;
    if (signal.signalId === activeSignal?.signalId) activeSignal.clockOffset = clockOffset;
    if (open || signal.signalId !== lastSeenSignalId) {
      renderSignal(signal,{clockOffset,restored:true});
    }
  } catch {
    // Keep the displayed countdown running when the connection drops.
  } finally {
    syncingSignal = false;
  }
}

byId('resume-signal').onclick = () => {
  if (sharedSignal && Date.now() + sharedSignal.clockOffset < sharedSignal.expiresAt) {
    renderSignal(sharedSignal,{clockOffset:sharedSignal.clockOffset,restored:true});
  } else {
    void syncSignal(true);
  }
};
setInterval(syncSignal,4000);
document.addEventListener('visibilitychange',() => void syncSignal());
window.addEventListener('focus',() => void syncSignal());
byId('selection').onsubmit = async event => {
  event.preventDefault();
  if (!selectedAsset) return;
  const expiry = selectedDuration();
  const error = byId('selection-error');
  error.hidden = Number.isInteger(expiry) && expiry >= 5 && expiry <= 86400;
  if (!error.hidden) {
    error.textContent = 'Выберите длительность от 5 секунд до 24 часов.';
    return;
  }
  await runAnalysis(selectedAsset,expiry);
};
byId('quick-start').onclick = () => {
  if (screen !== 'mode' || !config?.quickPairs.length) return;
  screenTo('quick-info');
};
byId('quick-continue').onclick = () => {
  if (screen !== 'quick-info' || !config?.quickPairs.length) return;
  void sound.play('start');
  void runAnalysis();
};
function updateTimer() {
  if (screen !== 'result' || !activeSignal) return;
  const {entryAt,expiresAt,clockOffset} = activeSignal;
  const now = Date.now() + clockOffset;
  const waiting = now < entryAt;
  const finished = now >= expiresAt;
  const target = waiting ? entryAt : expiresAt;
  const left = seconds(target - now);
  byId('timer-title').textContent = finished ? 'Время сделки истекло' : waiting ? 'До начала торговли' : 'До окончания сделки';
  byId('timer').textContent = timeLeft(left);
  byId('clock').textContent = new Date(target).toLocaleTimeString('ru-RU');
  byId('outcomes').hidden = !finished;
}
setInterval(updateTimer,150);
for (const [id,message] of [['win','Так держать, рыцарь!'],['loss','Убыток это не поражение, это причина идти дальше']]) {
  byId(id).onclick = () => {
    void sound.play(id);
    activeSignal = undefined;
    byId('trade-details').hidden = true;
    const text = byId('feedback-message');
    text.className = id;
    byId('win-knight').hidden = id !== 'win';
    byId('loss-knight').hidden = id !== 'loss';
    byId('feedback').hidden = false;
    text.textContent = message;
  };
}

const names = {lose:'Увы, нет',retry:'Ещё раз'};
const disc = byId('wheel-disc');
const demoWheel = () => demo && config?.wheelEnabled === false;
const holidayOpen = () => wheelIsOpen(Date.now() + holidayClockOffset);
const wheelVisible = (open = holidayOpen()) => Boolean(open && (demoWheel() || config?.wheelEnabled));
function updateHolidayEffects() {
  const open = holidayOpen();
  const showWheel = wheelVisible(open);
  stage.toggleAttribute('data-holiday-snow', open);
  byId('fortune-open').hidden = screen !== 'home' || !showWheel;
  if (screen === 'fortune' && !showWheel) wheelNote();
}
const wheelLabels = {lose:'Увы,\nнет',retry:'Ещё\nраз',meme:'$5000'};
disc.replaceChildren(...wheelSectors.map((outcome,index) => {
  const label = document.createElement('span');
  label.style.setProperty('--angle',index * wheelSectorAngle + 'deg');
  label.textContent = wheelLabels[outcome];
  return label;
}));
updateHolidayEffects();
setInterval(updateHolidayEffects,1000);
function wheelNote(message = wheelResult) {
  const open = wheelVisible();
  byId('wheel-status').textContent = open ? message || 'Доступных прокрутов: ' + remaining : 'Новогоднее колесо сейчас закрыто.';
  byId('wheel-form').hidden = !open || !wheelReady || spinning || remaining > 0 || (demoWheel() && demoCodeUsed);
  byId('spin').disabled = !open || !wheelReady || spinning || remaining < 1;
  byId('wheel-admin').hidden = !open || !config?.wheelAdmin || demoWheel();
}
async function initWheel() {
  if (demoWheel()) {
    wheelReady = true;
    wheelNote(demoCodeUsed ? undefined : 'Введите промокод.');
    return;
  }
  wheelReady = false;
  wheelNote('Проверяем доступ…');
  try {
    const state = await request('/api/wheel/status');
    remaining = state.remaining;
    wheelReady = true;
    wheelNote();
  } catch (error) { wheelNote(error.message); }
}
byId('wheel-form').onsubmit = async event => {
  event.preventDefault();
  if (!wheelVisible() || !wheelReady) return;
  const submit = byId('redeem-code');
  if (submit.disabled) return;
  submit.disabled = true;
  const code = byId('code').value.trim();
  try {
    if (demoWheel()) {
      if (code !== 'TEST') throw new Error('Неверный код.');
      if (demoCodeUsed) throw new Error('Код уже использован.');
      demoCodeUsed = true;
      remaining = 1;
    } else {
      const result = await request('/api/wheel/redeem',{code});
      remaining = result.remaining;
    }
    byId('code').value = '';
    wheelNote('Доступных прокрутов: ' + remaining);
  } catch (error) { wheelNote(error.message); }
  finally { submit.disabled = false; }
};
byId('spin').onclick = async () => {
  if (!wheelVisible() || !wheelReady || spinning || remaining < 1) return;
  spinning = true;
  wheelNote('Колесо вращается…');
  try {
    let outcome;
    if (demoWheel()) {
      outcome = wheelStop(++demoSpins, count => Math.floor(Math.random() * count));
      outcome.remaining = remaining - 1 + Number(outcome.result === 'retry');
    } else outcome = await request('/api/wheel/spin',{});
    remaining = outcome.remaining;
    const from = rotation;
    const target = (360 - outcome.sector * wheelSectorAngle - outcome.offset) % 360;
    rotation += 1800 + (target - rotation % 360 + 360) % 360;
    const animation = disc.animate([{transform:'rotate(' + from + 'deg)'},{transform:'rotate(' + rotation + 'deg)'}],
      {duration:reduced.matches ? 220 : 3200,easing:'cubic-bezier(.12,.73,.13,1)',fill:'forwards'});
    await animation.finished;
    disc.style.transform = 'rotate(' + rotation % 360 + 'deg)';
    rotation %= 360;
    animation.cancel();
    wheelResult = names[outcome.result] + ' · прокрутов: ' + remaining;
  } catch (error) { wheelResult = error.message; }
  finally { spinning = false; wheelNote(); }
};
byId('create-promo').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { code } = await request('/api/wheel/admin/promos',{});
    byId('new-promo').value = code;
    byId('promo-result').hidden = false;
    byId('promo-status').textContent = 'Готово. Этот код можно использовать один раз.';
  } catch (error) { byId('promo-status').textContent = error.message; }
  finally { button.disabled = false; }
};
byId('copy-promo').onclick = async () => {
  const input = byId('new-promo');
  try {
    await navigator.clipboard.writeText(input.value);
    byId('promo-status').textContent = 'Промокод скопирован.';
  } catch {
    input.focus();
    input.select();
    byId('promo-status').textContent = 'Промокод выделен. Скопируйте его вручную.';
  }
};

let assetCategory = 'forex';
let selectedAsset = '';
const assetCollator = new Intl.Collator('ru',{numeric:true,sensitivity:'base'});
const favoritesKey = 'imperium.favoriteAssets';
const byName = (a,b) => assetCollator.compare(a.label,b.label);

function readFavorites() {
  try {
    const ids = JSON.parse(localStorage.getItem(favoritesKey));
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []);
  } catch { return new Set(); }
}
const favorites = readFavorites();

function selectedDuration() {
  if (byId('expiry').value !== 'custom') return Number(byId('expiry').value);
  return 3600 * Number(byId('expiry-hours').value) + 60 * Number(byId('expiry-minutes').value) +
    Number(byId('expiry-seconds').value);
}

function updateDuration() {
  const custom = byId('expiry').value === 'custom';
  byId('custom-expiry').hidden = !custom;
  for (const input of byId('custom-expiry').querySelectorAll('input')) input.disabled = !custom;
  byId('selection-error').hidden = true;
  const expiry = selectedDuration();
  const valid = Number.isInteger(expiry) && expiry >= 5 && expiry <= 86400;
  byId('analysis-summary').textContent = 'Анализ свечей M1 · Сделка ' + (valid ? duration(expiry) : '—');
}

function searchKey(value) {
  return value.toLowerCase().replace(/[^\p{Letter}\p{Number}]/gu,'');
}
function showAssetFlags(asset,button) {
  if (!asset.flags?.length) return;
  const flags = document.createElement('span');
  flags.className = 'asset-flags';
  flags.setAttribute('aria-hidden','true');
  for (const code of asset.flags) {
    const flag = document.createElement('img');
    flag.src = '/flags/' + code + '.svg';
    flag.alt = '';
    flag.loading = 'lazy';
    flag.width = 24;
    flag.height = 24;
    flags.append(flag);
  }
  button.append(flags);
}
function assetRow(asset) {
  const row = document.createElement('li');
  row.className = 'asset-row';
  row.classList.toggle('selected',selectedAsset === asset.id);

  const pinned = favorites.has(asset.id);
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'asset-star';
  star.textContent = pinned ? '★' : '☆';
  star.dataset.favorite = asset.id;
  star.setAttribute('aria-pressed',String(pinned));
  star.setAttribute('aria-label',(pinned ? 'Убрать из избранного: ' : 'В избранное: ') + asset.label);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'asset-option';
  button.dataset.asset = asset.id;
  button.setAttribute('aria-pressed',String(selectedAsset === asset.id));
  showAssetFlags(asset,button);
  const label = document.createElement('span');
  label.textContent = asset.label;
  button.append(label);
  row.append(star,button);
  return row;
}
function filterAssets({resetScroll = false, favoriteFocus = ''} = {}) {
  const list = byId('asset-list');
  const scroll = resetScroll ? 0 : list.scrollTop;
  const words = byId('asset-search').value.trim().split(/\s+/).map(searchKey).filter(Boolean);
  const popular = assetCategory === 'forex' && byId('asset-sort').value === 'popular';
  const assets = config.pairs.filter(asset =>
    (assetCategory === 'favorites' ? favorites.has(asset.id) : asset.category === assetCategory) &&
    words.every(word => searchKey(asset.label).includes(word) || searchKey(asset.id).includes(word))
  ).sort((a,b) =>
    Number(favorites.has(b.id)) - Number(favorites.has(a.id)) ||
    (popular ? (b.fxTurnover || 0) - (a.fxTurnover || 0) : 0) ||
    byName(a,b)
  );
  if (!assets.some(asset => asset.id === selectedAsset)) {
    selectedAsset = assets.length === 1 ? assets[0].id : '';
  }
  list.replaceChildren(...assets.map(assetRow));
  list.hidden = !assets.length;
  list.scrollTop = scroll;
  if (favoriteFocus) {
    const star = list.querySelector('[data-favorite="' + CSS.escape(favoriteFocus) + '"]');
    if (star) star.focus({preventScroll:true});
    else byId('asset-search').focus({preventScroll:true});
  }
  const empty = byId('asset-empty');
  empty.hidden = Boolean(assets.length);
  empty.textContent = assetCategory === 'favorites' && !words.length ? 'Избранных активов пока нет.' : 'Активы не найдены.';
  byId('asset-sort').hidden = assetCategory !== 'forex';
  byId('popularity-note').hidden = !popular;
  byId('continue').disabled = !selectedAsset || (!config.expiries.length && !config.customExpiry);
}

function chooseAsset(id) {
  selectedAsset = id;
  const options = byId('asset-list').querySelectorAll('[data-asset]');
  for (const option of options) {
    const chosen = option.dataset.asset === id;
    option.setAttribute('aria-pressed',String(chosen));
    option.closest('li').classList.toggle('selected',chosen);
  }
  byId('continue').disabled = !config.expiries.length && !config.customExpiry;
}

try {
  config = await loadConfig();
  byId('invites-open').hidden = !config.inviteAdmin;
  byId('quick-start').disabled = config.quickPairs.length === 0;
  holidayClockOffset = config.serverNow - Date.now();
  sound.setCustomEffects(config.customEffects);
  updateHolidayEffects();
  selectedAsset = config.pairs.some(asset => asset.id === 'EURUSD_otc') ? 'EURUSD_otc' : '';
  filterAssets();
  byId('asset-categories').onclick = event => {
    const tab = event.target.closest('[data-category]');
    if (!tab || tab.dataset.category === assetCategory) return;
    assetCategory = tab.dataset.category;
    for (const button of byId('asset-categories').querySelectorAll('[data-category]')) {
      button.setAttribute('aria-pressed',String(button === tab));
    }
    byId('asset-search').value = '';
    filterAssets({resetScroll:true});
  };
  byId('asset-search').oninput = () => filterAssets({resetScroll:true});
  byId('asset-sort').onchange = () => filterAssets({resetScroll:true});
  byId('asset-list').onclick = event => {
    const star = event.target.closest('[data-favorite]');
    if (star) {
      const id = star.dataset.favorite;
      if (favorites.has(id)) favorites.delete(id);
      else favorites.add(id);
      try { localStorage.setItem(favoritesKey,JSON.stringify([...favorites])); } catch {}
      filterAssets({resetScroll:favorites.has(id),favoriteFocus:id});
      return;
    }
    const option = event.target.closest('[data-asset]');
    if (option) chooseAsset(option.dataset.asset);
  };
  for (const expiry of config.expiries) byId('expiry').add(new Option(duration(expiry),expiry));
  if (config.expiries.includes(60)) byId('expiry').value = '60';
  if (config.customExpiry) byId('expiry').add(new Option('Своё время','custom'));
  byId('expiry').onchange = updateDuration;
  for (const unit of ['hours','minutes','seconds']) byId('expiry-' + unit).oninput = updateDuration;
  updateDuration();
  screenTo('home');
  void syncSignal();
} catch (error) {
  showInviteGate(error.message || 'Сервис недоступен.');
}
