const supported = new Set([
  'ru','en','uk','az','ka','hy','kk','uz','ky','tg','tk','be','ro-MD','hi','bn-IN','ur',
  'tr','ar','fa','es','pt-BR','de','fr','it','pl','id','vi','th','zh-Hans','ja','ko',
  'fil','ms','ne','bn-BD','ta'
]);
const regional = { ro:'ro-MD',bn:'bn-IN',pt:'pt-BR',zh:'zh-Hans',tl:'fil' };
const rightToLeft = new Set(['ar','fa','ur']);

export function detectLocale(preferences) {
  for (const preference of preferences) {
    if (typeof preference !== 'string') continue;
    try {
      const tag = new Intl.Locale(preference.replaceAll('_','-'));
      if (supported.has(tag.baseName)) return tag.baseName;
      if (tag.language === 'bn' && tag.region === 'BD') return 'bn-BD';
      const locale = regional[tag.language] ?? tag.language;
      if (supported.has(locale)) return locale;
    } catch {
      // A malformed tag should not prevent trying the next language.
    }
  }
  return 'ru';
}

export async function loadMessages(locale) {
  if (locale === 'ru' || !supported.has(locale)) return {};
  return (await import(`./locales/${locale}.mjs`)).default;
}

export function translate(messages, message, values = {}, rtl = false) {
  const text = Object.hasOwn(messages,message) ? messages[message] : message;
  return text.replace(/\{([a-z]+)\}/g,(placeholder,key) => {
    if (!Object.hasOwn(values,key)) return placeholder;
    const value = String(values[key]);
    return rtl ? '\u2068' + value + '\u2069' : value;
  });
}

const inBrowser = typeof document !== 'undefined';
const preferred = inBrowser ? detectLocale([...(navigator.languages ?? []),navigator.language]) : 'ru';
let messages = {};
let selected = preferred;
try {
  messages = await loadMessages(preferred);
} catch (error) {
  console.error('Could not load the Imperium locale.',error);
  selected = 'ru';
}
export const locale = selected;
const rtl = rightToLeft.has(locale);
const numbers = new Intl.NumberFormat(locale);
const percentages = new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:2});
export const formatPercent = value => percentages.format(value);

export function t(message, values = {}) {
  const formatted = Object.fromEntries(Object.entries(values).map(([key,value]) =>
    [key,typeof value === 'number' ? numbers.format(value) : value]));
  return translate(messages,message,formatted,rtl);
}

export function translateServerMessage(message) {
  if (typeof message !== 'string') return '';
  const invitation = /^Попросите администратора прислать приглашение\. Ваш Telegram ID: (\d+)$/.exec(message);
  if (invitation) return t('Попросите администратора прислать приглашение. Ваш Telegram ID: {id}',{id:invitation[1]});
  const payout = /^Нет подтверждённой выплаты от (\d+)% для этого актива и срока\.$/.exec(message);
  if (payout) return t('Нет подтверждённой выплаты от {percent}% для этого актива и срока.',{percent:payout[1]});
  return t(message);
}

export function translateDocument() {
  document.documentElement.lang = locale;
  document.documentElement.dir = rtl ? 'rtl' : 'ltr';
  if (locale === 'ru') return;
  const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = node.nodeValue.trim();
    if (Object.hasOwn(messages,text)) node.nodeValue = node.nodeValue.replace(text,() => messages[text]);
  }
  for (const node of document.querySelectorAll('[aria-label],[title],[placeholder],[alt]')) {
    for (const attr of ['aria-label','title','placeholder','alt']) {
      const text = node.getAttribute(attr);
      if (text && Object.hasOwn(messages,text)) node.setAttribute(attr,messages[text]);
    }
  }
}
