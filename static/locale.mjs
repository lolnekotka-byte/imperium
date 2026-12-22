const supported = new Set(['ru','en','uk','es','de','fr','pt-BR','tr','hi','ar','zh-Hans','pl']);
const variants = { pt:'pt-BR',zh:'zh-Hans' };

export function detectLocale(preferences) {
  for (const preference of preferences) {
    if (typeof preference !== 'string') continue;
    try {
      const tag = new Intl.Locale(preference);
      const language = variants[tag.language] ?? tag.language;
      if (supported.has(language)) return language;
    } catch {
      // Try the next preference if this language tag is invalid.
    }
  }
  return 'ru';
}

const deviceLocale = detectLocale([...(navigator.languages ?? []),navigator.language]);
let selected = deviceLocale;
let dictionary = {};
if (deviceLocale !== 'ru') {
  try {
    dictionary = (await import(`./locales/${deviceLocale}.mjs`)).default;
  } catch {
    selected = 'ru';
  }
}
export const locale = selected;

export function t(message, slots = {}) {
  const translation = Object.hasOwn(dictionary,message) ? dictionary[message] : message;
  return translation.replace(/\{([a-z]+)\}/g,(placeholder,key) => {
    if (!Object.hasOwn(slots,key)) return placeholder;
    const value = String(slots[key]);
    return locale === 'ar' ? '\u2068' + value + '\u2069' : value;
  });
}

export function translateMessage(message) {
  if (typeof message !== 'string') return '';
  const invite = /^Попросите администратора прислать приглашение\. Ваш Telegram ID: (\d+)$/.exec(message);
  if (invite) return t('Попросите администратора прислать приглашение. Ваш Telegram ID: {id}',{id:invite[1]});
  return t(message);
}

export function translateDocument() {
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = node.nodeValue.trim();
    if (Object.hasOwn(dictionary,text)) node.nodeValue = node.nodeValue.replace(text,() => dictionary[text]);
  }
  const attributes = ['aria-label','title','placeholder','alt'];
  for (const node of document.querySelectorAll('[aria-label],[title],[placeholder],[alt]')) {
    for (const attr of attributes) {
      const value = node.getAttribute(attr);
      if (Object.hasOwn(dictionary,value)) node.setAttribute(attr,dictionary[value]);
    }
  }
}
