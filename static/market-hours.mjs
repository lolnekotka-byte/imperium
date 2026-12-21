const weekday = new Intl.DateTimeFormat('en-US',{ timeZone:'Europe/Kyiv', weekday:'short' });
const date = new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/Kyiv', year:'numeric',month:'2-digit',day:'2-digit' });
export const marketDate = now => date.format(now);

export function isWeekend(now) {
  const day = weekday.format(now);
  return day === 'Sat' || day === 'Sun';
}

export const isOtc = pair => /_otc$/i.test(pair);
export const canTrade = (pair, now) => isOtc(pair) || !isWeekend(now);
export const weekendMessage = 'В выходные доступны только активы OTC.';
