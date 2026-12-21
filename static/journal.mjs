import { locale, t, formatPercent } from './i18n.mjs';
import { marketDate } from './market-hours.mjs';
import { seriesExposure } from './risk-sizing.mjs';

const byId = id => document.getElementById(id);
const money = new Intl.NumberFormat(locale,{maximumFractionDigits:2});
const format = cents => money.format(cents / 100);
const cents = value => Math.round(Number(value) * 100);
const outcomes = {win:t('Прибыль'),loss:t('Убыток'),refund:t('Возврат'),skip:t('Пропустил')};
const dayOf = (month,day) => month+'-'+String(day).padStart(2,'0');
const validMonth = value => /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(value);

export function mountJournal(request, onRecorded) {
  const month = byId('journal-month');
  const riskForm = byId('risk-form');
  const planForm = byId('plan-form');
  const outcomeForm = byId('outcome-form');
  const dialog = byId('outcome-dialog');
  const status = byId('journal-status');
  let settings;
  let selectedDays = new Set();
  let pending;
  let renderRevision = 0;

  function setForm(form, values, keys) {
    for (const name of keys) form.elements[name].value = values?.[name] ? values[name] / 100 : '';
  }

  function showExposure() {
    const { deposit,firstStake,maxCovers,maxDailyLoss,multiplier } = riskForm.elements;
    const covers = Number(maxCovers.value);
    const factor = cents(multiplier.value);
    const total = Number.isInteger(covers) && covers>=0 && covers<=50 && factor>=100 && factor<=1000
      ? seriesExposure(cents(firstStake.value),factor,covers) : 0;
    const balance = cents(deposit.value);
    const limit = cents(maxDailyLoss.value);
    byId('risk-exposure').textContent = balance > 0 && total > 0
      ? t('При убытке по всей серии расход составит {amount} ({percent} депозита).',{
        amount:format(total),percent:formatPercent(total / balance)
      }) + (total > balance || (limit > 0 && total > limit) ? ' ' + t('Серия превышает заданный лимит.') : '')
      : '';
  }

  function renderCalendar() {
    const container = byId('plan-calendar');
    const key = month.value;
    container.replaceChildren();
    if (!validMonth(key)) return;
    const [year,number] = key.split('-').map(Number);
    const offset = (new Date(Date.UTC(year,number-1,1)).getUTCDay() + 6) % 7;
    const weekday = new Intl.DateTimeFormat(locale,{weekday:'short',timeZone:'UTC'});
    for (let day=1;day<=7;day++) {
      const label = document.createElement('span');
      label.textContent = weekday.format(Date.UTC(2024,0,day));
      container.append(label);
    }
    for (let index=0;index<offset;index++) container.append(document.createElement('span'));
    const count = new Date(Date.UTC(year,number,0)).getUTCDate();
    for (let day=1;day<=count;day++) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = money.format(day);
      const selected = selectedDays.has(day);
      const result = settings?.days[dayOf(key,day)];
      button.setAttribute('aria-pressed',String(selected));
      const date = new Date(Date.UTC(year,number-1,day)).toLocaleDateString(locale,{timeZone:'UTC'});
      button.setAttribute('aria-label',result?.count ? t('{date}, результат {amount}',{date,amount:format(result.net)}) : date);
      button.toggleAttribute('data-played',Boolean(result?.count));
      button.onclick = () => {
        if (selectedDays.has(day)) selectedDays.delete(day);
        else selectedDays.add(day);
        button.setAttribute('aria-pressed',String(selectedDays.has(day)));
        updateProgress();
      };
      container.append(button);
    }
  }

  function updateProgress() {
    const played = [...selectedDays].filter(day=>settings?.days[dayOf(month.value,day)]?.count).length;
    byId('plan-days').textContent = t('Выбрано дней: {count} · выполнено: {played}',{count:selectedDays.size,played});
    const goal = cents(planForm.elements.goal.value);
    const net = settings?.summary.net ?? 0;
    byId('plan-progress').textContent = goal > 0
      ? t('Факт {amount} из {goal} · {percent} цели',{amount:format(net),goal:format(goal),percent:formatPercent(net / goal)})
      : '';
  }

  function renderSummary(summary) {
    const total = summary.win + summary.loss;
    const values = [
      [t('Результат'),format(summary.net)],[t('Макс. просадка'),format(summary.drawdown)],
      [t('Прибыль / убыток'),money.format(summary.win) + ' / ' + money.format(summary.loss)],
      [t('Возврат / пропуск'),money.format(summary.refund) + ' / ' + money.format(summary.skip)],
      [t('Доля прибыльных'),total ? formatPercent(summary.win / total) : '—']
    ];
    byId('journal-summary').replaceChildren(...values.flatMap(([label,value]) => {
      const term = document.createElement('dt');
      const detail = document.createElement('dd');
      term.textContent = label;
      detail.textContent = value;
      return [term,detail];
    }));
  }

  function renderHistory(items, pairs, now) {
    byId('journal-history').replaceChildren(...items.map(item => {
      const li = document.createElement('li');
      const label = pairs.find(pair=>pair.id===item.pair)?.label ?? item.pair;
      const effect = item.outcome ? ' · '+outcomes[item.outcome]+' · '+format(item.net) : '';
      li.textContent = label + ' · ' + new Date(item.entry_at).toLocaleString(locale,{timeZone:'Europe/Kyiv'}) + effect;
      if (!item.outcome && now >= item.expires_at) {
        const select = document.createElement('select');
        select.setAttribute('aria-label',t('Результат сделки {asset}',{asset:label}));
        select.add(new Option(t('Отметить результат'),''));
        for (const [key,text] of Object.entries(outcomes)) select.add(new Option(text,key));
        select.onchange = () => {
          if (select.value) openOutcome(item.signal_id,select.value,() => refresh(pairs));
          select.value = '';
        };
        li.append(select);
      }
      return li;
    }));
  }

  async function refresh(pairs) {
    const revision = ++renderRevision;
    try {
      const response = await request('/api/journal/overview?month='+encodeURIComponent(month.value));
      if (revision !== renderRevision) return;
      settings = response;
      month.value = settings.month;
      setForm(riskForm,settings.risk,['deposit','firstStake','maxDailyLoss','dailyGoal']);
      riskForm.elements.maxCovers.value = settings.risk?.maxCovers ?? '';
      riskForm.elements.multiplier.value = (settings.risk?.multiplier ?? 100) / 100;
      setForm(planForm,settings.plan,['deposit','goal']);
      if (!settings.plan) setForm(planForm,settings.risk,['deposit']);
      selectedDays = new Set(settings.plan?.dates ?? []);
      byId('plan-day-count').value = selectedDays.size || '';
      showExposure();
      renderCalendar();
      updateProgress();
      renderSummary(settings.summary);
      renderHistory(settings.history,pairs,settings.serverNow);
      status.textContent = '';
    } catch (error) { if (revision === renderRevision) status.textContent = error.message; }
  }

  function openOutcome(signalId, outcome, done) {
    pending = {signalId,outcome,done};
    outcomeForm.reset();
    byId('outcome-title').textContent = outcomes[outcome];
    const stake = outcome !== 'skip';
    const net = outcome === 'win';
    byId('outcome-stake-label').hidden = !stake;
    byId('outcome-net-label').hidden = !net;
    outcomeForm.elements.stake.required = stake;
    outcomeForm.elements.net.required = net;
    byId('outcome-status').textContent = '';
    dialog.showModal();
  }

  outcomeForm.onsubmit = async event => {
    event.preventDefault();
    if (!pending) return;
    const {signalId,outcome,done} = pending;
    const stake = outcome === 'skip' ? 0 : cents(outcomeForm.elements.stake.value);
    const net = outcome === 'win' ? cents(outcomeForm.elements.net.value) : outcome === 'loss' ? -stake : 0;
    const submit = outcomeForm.querySelector('[type="submit"]');
    submit.disabled = true;
    byId('outcome-cancel').disabled = true;
    try {
      await request('/api/journal/outcome',{signalId,outcome,stake,net});
      if (dialog.open) dialog.close();
      onRecorded(signalId,outcome);
      if (done) await done();
    } catch (error) { byId('outcome-status').textContent = error.message; }
    finally {
      submit.disabled = false;
      byId('outcome-cancel').disabled = false;
    }
  };
  byId('outcome-cancel').onclick = () => dialog.close();
  dialog.addEventListener('cancel',event => {
    if (outcomeForm.querySelector('[type="submit"]').disabled) event.preventDefault();
  });
  byId('plan-fill').onclick = () => {
    const count = Number(byId('plan-day-count').value);
    if (!validMonth(month.value) || !Number.isInteger(count) || count < 1) {
      status.textContent = t('Укажите количество торговых дней.');
      return;
    }
    const [year,number] = month.value.split('-').map(Number);
    const end = new Date(Date.UTC(year,number,0)).getUTCDate();
    const workdays = Array.from({length:end},(_,index)=>index+1).filter(day => {
      const weekday = new Date(Date.UTC(year,number-1,day)).getUTCDay();
      return weekday >= 1 && weekday <= 5;
    });
    if (count > workdays.length) {
      status.textContent = t('Будних дней в этом месяце: {count}. Дополнительные даты можно выбрать вручную.',{count:workdays.length});
      return;
    }
    selectedDays = new Set(workdays.slice(0,count));
    if (!planForm.elements.goal.value && settings?.risk) {
      planForm.elements.goal.value = settings.risk.dailyGoal * count / 100;
    }
    status.textContent = '';
    renderCalendar();
    updateProgress();
  };

  function open(pairs) {
    if (!month.value) month.value = marketDate(Date.now()).slice(0,7);
    month.onchange = () => refresh(pairs);
    riskForm.oninput = showExposure;
    planForm.oninput = updateProgress;
    riskForm.onsubmit = event => {
      const {deposit,firstStake,maxCovers,maxDailyLoss,dailyGoal,multiplier} = riskForm.elements;
      return save(event,'risk',{
        deposit:cents(deposit.value),firstStake:cents(firstStake.value),maxCovers:Number(maxCovers.value),
        maxDailyLoss:cents(maxDailyLoss.value),dailyGoal:cents(dailyGoal.value),multiplier:cents(multiplier.value)
      },pairs);
    };
    planForm.onsubmit = event => save(event,'plan',{
      month:month.value,deposit:cents(planForm.elements.deposit.value),
      goal:cents(planForm.elements.goal.value),dates:[...selectedDays]
    },pairs);
    void refresh(pairs);
  }
  async function save(event,path,data,pairs) {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      await request('/api/journal/'+path,data);
      await refresh(pairs);
      status.textContent = t('Сохранено.');
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  return { open, openOutcome };
}
