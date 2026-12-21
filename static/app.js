import { locale, t, translateDocument, translateServerMessage, formatPercent } from './i18n.mjs';
import { mountBackgroundMotion } from './background-motion.mjs';
import { mountSound } from './sound.mjs';
import { analyze } from './strategy.mjs';
import { selectQuickSignal } from './quick-start.mjs';
import { canTrade, isOtc, isWeekend, weekendMessage } from './market-hours.mjs';
import { mountJournal } from './journal.mjs';
import { syntheticSnapshot } from './synthetic-market.mjs';
import { wheelIsOpen, wheelSectorAngle, wheelSectors, wheelStop } from './wheel.mjs';

translateDocument();

const byId = id => document.getElementById(id);
byId('invite-gate-message').hidden = false;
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
let latestSignal;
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
const durationUnits = ['hour','minute','second'].map(unit =>
  new Intl.NumberFormat(locale,{style:'unit',unit,unitDisplay:'short'}));
const duration = value => [Math.floor(value / 3600),Math.floor(value % 3600 / 60),value % 60]
  .map((part,index) => part ? durationUnits[index].format(part) : '').filter(Boolean).join(' ');
const timerDigits = new Intl.NumberFormat(locale,{minimumIntegerDigits:2,useGrouping:false});
const pad = value => timerDigits.format(value);
function timeLeft(value) {
  const hours = Math.floor(value / 3600);
  const rest = pad(Math.floor(value % 3600 / 60)) + ':' + pad(value % 60);
  return hours ? pad(hours) + ':' + rest : rest;
}

async function request(path, data) {
  let response, result;
  try {
    response = await fetch(path, {
      method:data === undefined ? 'GET' : 'POST',
      signal:AbortSignal.timeout(path === '/api/analyze' || path === '/api/quick-start' ? 18000 : 10500),
      headers:{'Content-Type':'application/json','X-Telegram-Init-Data':tg?.initData || ''},
      body:data === undefined ? undefined : JSON.stringify(data)
    });
    result = await response.json();
  } catch {
    throw new Error(t('Сервис временно недоступен.'));
  }
  if (result.accessRequired) {
    if (screen !== 'invite-gate') showInviteGate(translateServerMessage(result.error),true);
    throw Object.assign(new Error(translateServerMessage(result.error)),{accessRequired:true});
  }
  if (!response.ok) throw new Error(result.error ? translateServerMessage(result.error) : t('Сервис временно недоступен.'));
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
  if (next === 'setup' && config) void refreshPayouts();
}
function showInviteGate(message, canRedeem = false) {
  run++;
  activeSignal = undefined;
  byId('invite-title').textContent = t('Вход по приглашению');
  byId('invite-gate-message').textContent = message;
  byId('invite-redeem').hidden = !canRedeem;
  screenTo('invite-gate');
}
function readInviteCode(value) {
  if (!value) return null;
  const codePattern = /^invite_[A-Za-z0-9_-]{32}$/;
  if (codePattern.test(value)) return value;
  try {
    const url = new URL(value);
    const code = url.searchParams.get('startapp');
    if (url.origin === 'https://t.me' && code && codePattern.test(code)) return code;
  } catch {}
  return null;
}
async function loadConfig() {
  try {
    return await request('/api/config');
  } catch (error) {
    if (!error.accessRequired) throw error;
    const code = [
      new URLSearchParams(tg?.initData).get('start_param'),
      new URLSearchParams(location.search).get('tgWebAppStartParam'),
      new URLSearchParams(location.hash.slice(1)).get('tgWebAppStartParam')
    ].map(readInviteCode).find(Boolean);
    if (!code) throw error;
    try {
      await request('/api/access/redeem',{code});
    } catch (redeemError) {
      error.message = redeemError.message;
      throw error;
    }
    return request('/api/config');
  }
}
byId('invite-redeem').onsubmit = async event => {
  event.preventDefault();
  const input = byId('invite-code');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const code = readInviteCode(input.value.trim());
  const status = byId('invite-gate-message');
  if (!code) {
    status.textContent = t('Вставьте полную ссылку-приглашение или код из неё.');
    return;
  }
  button.disabled = true;
  try {
    await request('/api/access/redeem',{code});
    input.value = '';
    initialize(await request('/api/config'));
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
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
  byId('invite-recipient').value = '';
  byId('invite-link').value = link;
  byId('invite-result').hidden = false;
});
manageAccess('invite-revoke','revoke','invite-revoke-id',() => {
  byId('invite-status').textContent = t('Доступ по приглашению отозван.');
  byId('invite-revoke-id').value = '';
});
byId('invite-copy').onclick = async () => {
  const input = byId('invite-link');
  try {
    await navigator.clipboard.writeText(input.value);
    byId('invite-status').textContent = t('Ссылка скопирована.');
  } catch {
    input.focus();
    input.select();
    byId('invite-status').textContent = t('Скопируйте выделенную ссылку.');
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
byId('invites-open').onclick = () => {
  screenTo('invites');
  void loadPayoutAdmin();
};
async function loadPayoutAdmin() {
  const panel = byId('payout-admin');
  const status = byId('payout-admin-status');
  try {
    const monitor = await request('/api/payouts/admin');
    panel.hidden = false;
    const modes = { off:t('выключен'), observe:t('наблюдение'), enforce:t('фильтрация') };
    byId('payout-threshold').value = monitor.threshold;
    byId('payout-monitor-state').textContent =
      t('Режим: {mode} · спорных выплат: {count}',{mode:modes[monitor.mode],count:monitor.conflicts});
  } catch (error) {
    panel.hidden = false;
    status.textContent = error.message;
  }
}
byId('payout-threshold-form').onsubmit = async event => {
  event.preventDefault();
  const status = byId('payout-admin-status');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request('/api/payouts/admin',{threshold:Number(byId('payout-threshold').value)});
    status.textContent = t('Порог сохранён.');
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
};
const journal = mountJournal(request,showOutcome);
byId('journal-open').onclick = () => {
  screenTo('journal');
  journal.open(config.pairs);
};
byId('fortune-open').onclick = () => {
  if (!wheelVisible()) return;
  screenTo('fortune');
  if (!spinning) initWheel();
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function previewSignal(pair, expiry, confirmAt) {
  const now = Date.now();
  if (pair === undefined) {
    const snapshots = config.quickPairs.filter(id => canTrade(id,now))
      .map(id => ({ pair:id,data:syntheticSnapshot(id,now) }));
    return { ...selectQuickSignal(snapshots,now),serverNow:now };
  }
  if (!canTrade(pair,now)) return { state:'market_unavailable',message:weekendMessage,serverNow:now };
  const result = analyze(syntheticSnapshot(pair,now,confirmAt !== undefined),now,confirmAt,{expirySeconds:expiry});
  if (result.state === 'signal' && !canTrade(pair,result.entryAt)) {
    return { state:'market_unavailable',message:weekendMessage,serverNow:now };
  }
  return { ...result,pair,serverNow:now };
}

async function runAnalysis(pair, expiry = 60, previousSignal, switchAsset = false) {
  const quick = previousSignal?.quick ?? pair === undefined;
  const thisRun = ++run;
  const label = quick ? t('По нейросети') : config.pairs.find(item => item.id === pair)?.label ?? pair;
  analysisBack = quick ? 'mode' : 'setup';
  byId('retry').textContent = quick ? t('К выбору режима') : t('К выбору актива');
  activeSignal = undefined;
  byId('signal-next').hidden = true;
  byId('signal-payout').hidden = true;
  byId('trade-details').hidden = false;
  byId('feedback').hidden = true;
  byId('scanned-pair').textContent = quick ? t('Сравниваем активы') : label;
  screenTo('scan');
  const startedAt = performance.now();
  let result;
  let clockOffset = 0;
  try {
    let confirmAt;
    do {
      const previous = previousSignal?.signalId;
      if (demo && config.demoAllowed) {
        result = previewSignal(pair,expiry,confirmAt);
      } else if (quick) {
        result = await request('/api/quick-start',{previous,switchAsset});
      } else {
        result = await request('/api/analyze',{pair,expiry,confirmAt,previous,switchAsset});
      }
      clockOffset = result.serverNow ? result.serverNow - Date.now() : 0;
      if (thisRun !== run) return;
      if (result.state === 'waiting_for_close') {
        pair = result.pair ?? pair;
        confirmAt = result.confirmAt;
        byId('scanned-pair').textContent = t('{asset} · ждём закрытия M5',{asset:label});
        await delay(Math.max(1200, confirmAt - Date.now() - clockOffset + 200));
        if (thisRun !== run) return;
      }
    } while (result.state === 'waiting_for_close');
  } catch (error) { result = {state:'market_unavailable',message:error.message}; }
  const hasScanTime = result.state !== 'signal' || result.entryAt - Date.now() - clockOffset > 8000;
  if (hasScanTime && performance.now() - startedAt < 350) await delay(Math.max(0,4000 - (performance.now() - startedAt)));
  if (thisRun !== run) return;
  renderResult(result,{pair,expiry,quick,clockOffset,previousSignal});
}

function renderResult(result,{pair,expiry,quick,clockOffset,previousSignal,restored = false}) {
  const label = quick ? t('По нейросети') : config.pairs.find(item=>item.id===pair)?.label ?? t('Сигнал');
  analysisBack = quick ? 'mode' : 'setup';
  byId('retry').textContent = quick ? t('К выбору режима') : t('К выбору актива');
  byId('trade-details').hidden = false;
  byId('feedback').hidden = true;
  byId('signal-payout').hidden = true;
  byId('pair-result').textContent = config.pairs.find(item => item.id === (result.pair ?? pair))?.label || label;
  const levelLabel = { level_breakout:t('Пробой уровня'), level_rejection:t('Отбой от уровня') };
  byId('signal-message').textContent = translateServerMessage(result.message) || (!demo && result.level !== undefined ?
    levelLabel[result.rule] + ' · ' + result.level : '');
  const patterns = byId('signal-patterns');
  patterns.hidden = demo || !result.patterns?.length;
  if (!patterns.hidden) {
    patterns.textContent = t('Паттерны M1 ({count}): {patterns}',{
      count:result.patterns.length,
      patterns:new Intl.ListFormat(locale).format(result.patterns.map(pattern => t(pattern.name)))
    });
  }
  const isLate = !restored && !result.reused && result.state === 'signal' && Date.now() + clockOffset >= (result.entryUntil ?? result.entryAt);
  if (isLate) byId('signal-message').textContent = t('Окно входа прошло. Запустите новый анализ.');
  const ready = result.state === 'signal' && !isLate;
  byId('direction').hidden = !ready;
  byId('signal-shield').hidden = !ready;
  byId('timing').hidden = !ready;
  byId('outcomes').hidden = true;
  byId('signal').classList.toggle('signal-enter',ready);
  screenTo('result');
  if (!ready) {
    activeSignal = previousSignal;
    updateTimer();
    return;
  }
  const payout = byId('signal-payout');
  if (Number.isFinite(result.payout)) {
    payout.textContent = formatPercent(result.payout / 100);
    payout.hidden = false;
  }
  if (!restored && !result.reused) void sound.play('reveal');
  byId('signal-shield').className = result.direction;
  byId('signal-arrow').textContent = result.direction === 'up' ? '↑' : '↓';
  byId('signal-direction').textContent = result.direction === 'up' ? t('На повышение') : t('На понижение');
  activeSignal = {...result,pair:result.pair ?? pair,expiry,clockOffset,quick};
  if (activeSignal.signalId) {
    latestSignal = activeSignal;
    byId('current-signal').hidden = false;
  }
  if (result.outcome) showOutcome(result.signalId,result.outcome,true);
  updateTimer();
}

async function syncCurrentSignal(open = false) {
  if (!config?.journalEnabled || syncingSignal) return;
  syncingSignal = true;
  const revision = run;
  try {
    const {signal,serverNow} = await request('/api/journal/current');
    if (revision !== run || (screen !== 'home' && screen !== 'result')) return;
    const clockOffset = serverNow - Date.now();
    latestSignal = signal ? {...signal,clockOffset} : undefined;
    byId('current-signal').hidden = !signal;
    if (!signal) return;
    if (open || (screen === 'result' && activeSignal?.signalId && activeSignal.signalId !== signal.signalId)) {
      renderResult(signal,{...latestSignal,restored:true});
    } else if (screen === 'result' && activeSignal?.signalId === signal.signalId) {
      activeSignal.clockOffset = clockOffset;
      if (signal.outcome && signal.outcome !== activeSignal.outcome) showOutcome(signal.signalId,signal.outcome,true);
    }
  } catch (error) {
    if (open && screen === 'home') {
      const status=byId('quotes-status');
      status.textContent=error.message;
      status.hidden=false;
    }
  } finally { syncingSignal = false; }
}
byId('current-signal').onclick = () => {
  if (latestSignal) renderResult(latestSignal,{...latestSignal,restored:true});
  void syncCurrentSignal(true);
};
setInterval(() => {
  if (!document.hidden && (screen === 'home' || screen === 'result')) void syncCurrentSignal();
},3000);
document.addEventListener('visibilitychange',() => {
  if (!document.hidden && (screen === 'home' || screen === 'result')) void syncCurrentSignal();
});
byId('selection').onsubmit = async event => {
  event.preventDefault();
  if (!selectedAsset) return;
  const expiry = selectedDuration();
  const error = byId('selection-error');
  error.hidden = Number.isInteger(expiry) && expiry >= 5 && expiry <= 86400;
  if (!error.hidden) {
    error.textContent = t('Выберите длительность от 5 секунд до 24 часов.');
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
  const {entryAt,expiresAt,clockOffset,signalId,outcome} = activeSignal;
  const now = Date.now() + clockOffset;
  const waiting = now < entryAt;
  const finished = now >= expiresAt;
  const target = waiting ? entryAt : expiresAt;
  const left = seconds(target - now);
  byId('timer-title').textContent = finished ? t('Время сделки истекло') :
    waiting ? t('До входа в сделку с новой минуты (M1)') : t('До окончания сделки');
  byId('timer').textContent = timeLeft(left);
  byId('clock').textContent = new Date(target).toLocaleTimeString(locale);
  byId('outcomes').hidden = !signalId || !finished || Boolean(outcome);
  byId('signal-next').hidden = !signalId || now < entryAt + 15_000;
}
setInterval(updateTimer,150);
const outcomeMessages = {
  win:t('Так держать, рыцарь!'),loss:t('Убыток это не поражение, это причина идти дальше'),
  refund:t('Возврат сохранён.'),skip:t('Пропуск сохранён.')
};
function showOutcome(signalId,outcome,quiet = false) {
  if (screen !== 'result' || activeSignal?.signalId !== signalId) return;
  activeSignal.outcome = outcome;
  if (!quiet && (outcome === 'win' || outcome === 'loss')) void sound.play(outcome);
  byId('trade-details').hidden = true;
  const text = byId('feedback-message');
  text.className = outcome;
  byId('win-knight').hidden = outcome !== 'win';
  byId('loss-knight').hidden = outcome !== 'loss';
  byId('feedback').hidden = false;
  text.textContent = outcomeMessages[outcome];
}
for (const outcome of Object.keys(outcomeMessages)) {
  byId(outcome).onclick = () => {
    if (activeSignal?.signalId) journal.openOutcome(activeSignal.signalId,outcome);
  };
}
for (const [id,switchAsset] of [['signal-repeat',false],['signal-switch',true]]) {
  byId(id).onclick = () => {
    if (screen === 'result' && activeSignal?.signalId) {
      void runAnalysis(activeSignal.pair,activeSignal.expiry,activeSignal,switchAsset);
    }
  };
}

const names = {lose:t('Увы, нет'),retry:t('Ещё раз')};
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
const wheelLabels = {...names,meme:'$5000'};
disc.replaceChildren(...wheelSectors.map((outcome,index) => {
  const label = document.createElement('span');
  label.style.setProperty('--angle',index * wheelSectorAngle + 'deg');
  const text = document.createElement('bdi');
  text.textContent = wheelLabels[outcome];
  label.append(text);
  return label;
}));
updateHolidayEffects();
setInterval(updateHolidayEffects,1000);
function wheelNote(message = wheelResult) {
  const open = wheelVisible();
  byId('wheel-status').textContent = open ? message || t('Доступных прокрутов: {count}',{count:remaining}) : t('Новогоднее колесо сейчас закрыто.');
  byId('wheel-form').hidden = !open || !wheelReady || spinning || remaining > 0 || (demoWheel() && demoCodeUsed);
  byId('spin').disabled = !open || !wheelReady || spinning || remaining < 1;
  byId('wheel-admin').hidden = !open || !config?.wheelAdmin || demoWheel();
}
async function initWheel() {
  if (demoWheel()) {
    wheelReady = true;
    wheelNote(demoCodeUsed ? undefined : t('Введите промокод.'));
    return;
  }
  wheelReady = false;
  wheelNote(t('Проверяем доступ…'));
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
      if (code !== 'TEST') throw new Error(t('Неверный код.'));
      if (demoCodeUsed) throw new Error(t('Код уже использован.'));
      demoCodeUsed = true;
      remaining = 1;
    } else {
      const result = await request('/api/wheel/redeem',{code});
      remaining = result.remaining;
    }
    byId('code').value = '';
    wheelNote(t('Доступных прокрутов: {count}',{count:remaining}));
  } catch (error) { wheelNote(error.message); }
  finally { submit.disabled = false; }
};
byId('spin').onclick = async () => {
  if (!wheelVisible() || !wheelReady || spinning || remaining < 1) return;
  spinning = true;
  wheelNote(t('Колесо вращается…'));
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
    wheelResult = t('{result} · прокрутов: {count}',{result:names[outcome.result],count:remaining});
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
    byId('promo-status').textContent = t('Готово. Этот код можно использовать один раз.');
  } catch (error) { byId('promo-status').textContent = error.message; }
  finally { button.disabled = false; }
};
byId('copy-promo').onclick = async () => {
  const input = byId('new-promo');
  try {
    await navigator.clipboard.writeText(input.value);
    byId('promo-status').textContent = t('Промокод скопирован.');
  } catch {
    input.focus();
    input.select();
    byId('promo-status').textContent = t('Промокод выделен. Скопируйте его вручную.');
  }
};

let assetCategory = 'forex';
let selectedAsset = '';
let marketWeekend;
let payouts = {};
let payoutMinimum = 85;
let payoutExpiry;
let payoutRequest = 0;
let payoutClockOffset = 0;
const assetCollator = new Intl.Collator(locale,{numeric:true,sensitivity:'base'});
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
  byId('analysis-summary').textContent = t('Анализ свечей M1 · Сделка {duration}',{duration:valid ? duration(expiry) : '—'});
  if (screen === 'setup') void refreshPayouts();
}

function searchKey(value) {
  return value.normalize('NFKD').toLowerCase().replace(/отс/g,'otc').replace(/[^\p{Letter}\p{Number}]/gu,'');
}
const searchAliases = {
  BTC:'биткоин биткойн bitcoin',ETH:'эфириум эфир ethereum',SOL:'солана solana',ADA:'кардано cardano',
  DOGE:'догикоин dogecoin',TON:'тонкоин toncoin',TRX:'трон tron',BNB:'бинанс binance',AAPL:'эпл apple',
  MSFT:'майкрософт microsoft',TSLA:'тесла tesla',AMZN:'амазон amazon',NVDA:'нвидиа nvidia'
};
function assetSearchRank(asset,query,words) {
  const label = searchKey(asset.label);
  const id = searchKey(asset.id);
  if (label === query || id === query) return 0;
  if (label.startsWith(query) || id.startsWith(query)) return 1;
  const parts = asset.label.split(/[^\p{Letter}\p{Number}]+/u).map(searchKey);
  if (words.every(word => parts.some(part => part.startsWith(word)))) return 2;
  if (words.every(word => label.includes(word) || id.includes(word))) return 3;
  const aliases = Object.entries(searchAliases).find(([ticker]) =>
    asset.id === ticker || asset.id === ticker+'_otc' ||
    (asset.category === 'crypto' && asset.id.startsWith(ticker)))?.[1];
  if (aliases && words.every(word => word === 'otc' ? isOtc(asset.id) :
      aliases.split(' ').some(alias => alias.startsWith(word)))) return 3;
  return Infinity;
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
  star.setAttribute('aria-label',t(pinned ? 'Убрать из избранного: {asset}' : 'В избранное: {asset}',{asset:asset.label}));

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'asset-option';
  button.dataset.asset = asset.id;
  button.setAttribute('aria-pressed',String(selectedAsset === asset.id));
  button.disabled = !isSelectable(asset);
  if (button.disabled) button.title = marketWeekend && !isOtc(asset.id) ? t(weekendMessage) : t('Выплата ниже {percent}.',{percent:formatPercent(payoutMinimum / 100)});
  showAssetFlags(asset,button);
  const label = document.createElement('span');
  label.textContent = asset.label;
  label.dir = 'ltr';
  button.append(label);
  const quote = visiblePayout(asset.id);
  if (quote) {
    const payout = document.createElement('span');
    payout.className = 'asset-payout';
    payout.textContent = formatPercent(quote.percent / 100);
    payout.title = t('Выплата для выбранной длительности');
    button.append(payout);
  }
  row.append(star,button);
  return row;
}
function filterAssets({resetScroll = false, favoriteFocus = ''} = {}) {
  const list = byId('asset-list');
  const scroll = resetScroll ? 0 : list.scrollTop;
  const search = byId('asset-search').value.trim();
  const query = searchKey(search);
  const words = search.split(/\s+/).map(searchKey).filter(Boolean);
  const categoryOnly = !query;
  const popular = categoryOnly && assetCategory === 'forex' && byId('asset-sort').value === 'popular';
  const assets = config.pairs.filter(asset => !categoryOnly ||
    (assetCategory === 'favorites' ? favorites.has(asset.id) : asset.category === assetCategory)
  ).map(asset => ({ asset, rank:categoryOnly ? 0 : assetSearchRank(asset,query,words) }))
    .filter(({rank}) => Number.isFinite(rank)).sort(({asset:a,rank:rankA},{asset:b,rank:rankB}) =>
    rankA - rankB ||
    Number(favorites.has(b.id)) - Number(favorites.has(a.id)) ||
    (popular ? (b.fxTurnover || 0) - (a.fxTurnover || 0) : 0) ||
    byName(a,b)
  ).map(({asset}) => asset);
  const selectable = assets.filter(isSelectable);
  if (!selectable.some(asset => asset.id === selectedAsset)) {
    selectedAsset = selectable.length === 1 ? selectable[0].id : '';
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
  empty.textContent = assetCategory === 'favorites' && !words.length ? t('Избранных активов пока нет.') : t('Активы не найдены.');
  byId('asset-sort').hidden = !categoryOnly || assetCategory !== 'forex';
  byId('popularity-note').hidden = !popular;
  byId('continue').disabled = !selectedAsset || (!config.expiries.length && !config.customExpiry);
}

function visiblePayout(id) {
  const quote = payouts[id];
  return quote && quote.expiresAt > Date.now() + payoutClockOffset ? quote : null;
}
function isSelectable(asset) {
  const quote = visiblePayout(asset.id);
  return (!marketWeekend || isOtc(asset.id)) && (!quote || quote.percent >= payoutMinimum);
}

async function refreshPayouts() {
  if (!config?.payoutEnforced) return;
  const expiry = selectedDuration();
  if (payoutExpiry !== expiry) {
    payoutExpiry = expiry;
    payouts = {};
    if (screen === 'setup') filterAssets();
  }
  const revision = ++payoutRequest;
  if (!Number.isInteger(expiry) || expiry < 5 || expiry > 86400) return;
  try {
    const {payouts:updated,minimum,serverNow} = await request('/api/payouts?expiry='+expiry);
    if (revision !== payoutRequest) return;
    const changed = minimum !== payoutMinimum || Object.keys(payouts).length !== Object.keys(updated).length ||
      Object.keys(updated).some(id => payouts[id]?.percent !== updated[id].percent);
    payoutClockOffset = serverNow - Date.now();
    payoutMinimum = minimum;
    payouts = updated;
    if (changed && screen === 'setup') filterAssets();
  } catch {
    if (revision !== payoutRequest) return;
    if (Object.keys(payouts).length) {
      payouts = {};
      if (screen === 'setup') filterAssets();
    }
  }
}
setInterval(() => { if (screen === 'setup') void refreshPayouts(); },5000);
setInterval(() => {
  if (screen !== 'setup') return;
  const expired = Object.keys(payouts).filter(id=>!visiblePayout(id));
  if (!expired.length) return;
  for (const id of expired) delete payouts[id];
  filterAssets();
},1000);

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

function initialize(settings) {
  config = settings;
  byId('invites-open').hidden = !config.inviteAdmin;
  byId('journal-open').hidden = !config.journalEnabled;
  byId('quotes-status').hidden = config.quotesConfigured || (demo && config.demoAllowed);
  holidayClockOffset = config.serverNow - Date.now();
  refreshMarketAvailability();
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
  byId('expiry').replaceChildren();
  for (const expiry of config.expiries) byId('expiry').add(new Option(duration(expiry),expiry));
  if (config.expiries.includes(60)) byId('expiry').value = '60';
  if (config.customExpiry) byId('expiry').add(new Option(t('Своё время'),'custom'));
  byId('expiry').onchange = updateDuration;
  for (const unit of ['hours','minutes','seconds']) byId('expiry-' + unit).oninput = updateDuration;
  updateDuration();
  screenTo('home');
  void syncCurrentSignal();
}

function refreshMarketAvailability() {
  if (!config) return;
  const weekend = isWeekend(Date.now() + holidayClockOffset);
  if (weekend === marketWeekend) return;
  marketWeekend = weekend;
  const hasQuick = config.quickPairs.some(pair => !weekend || isOtc(pair));
  byId('quick-start').disabled = !hasQuick;
  byId('quick-continue').disabled = !hasQuick;
  if (screen === 'setup') filterAssets();
}
setInterval(refreshMarketAvailability,1000);

try {
  initialize(await loadConfig());
} catch (error) {
  showInviteGate(error.message || t('Сервис недоступен.'),error.accessRequired);
}
