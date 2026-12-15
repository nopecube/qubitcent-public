export const languages = {
  en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch', pt: 'Português',
  ru: 'Русский', ar: 'العربية', hi: 'हिन्दी', 'zh-Hans': '简体中文',
  ja: '日本語', ko: '한국어', id: 'Bahasa Indonesia', tr: 'Türkçe',
} as const;

export type Locale = keyof typeof languages;
const key = 'qubitcent.language';
export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(languages, value);
}
function initial(): Locale {
  // Script-free testnet pages pass the chosen language in their wallet links.
  if (typeof location !== 'undefined' && location.pathname === '/wallet.html') {
    const requested = new URLSearchParams(location.search).get('lang');
    if (isLocale(requested)) return requested;
  }
  const route = typeof location !== 'undefined' && location.pathname.split('/')[1];
  if (isLocale(route)) {
    try { localStorage.setItem(key, route); } catch { /* The URL is sufficient. */ }
    return route;
  }
  try {
    const saved = localStorage.getItem(key);
    if (isLocale(saved)) return saved;
  } catch { /* Storage is optional. */ }
  return 'en';
}

export let locale: Locale = initial();
const listeners = new Set<(value: Locale) => void>();
export function onLanguage(fn: (value: Locale) => void): () => void {
  listeners.add(fn);
  fn(locale);
  return () => listeners.delete(fn);
}
export function chooseLanguage(next: Locale): void {
  if (!isLocale(next) || next === locale) return;
  locale = next;
  try { localStorage.setItem(key, next); } catch { /* Use this page only. */ }
  for (const fn of listeners) fn(next);
}
