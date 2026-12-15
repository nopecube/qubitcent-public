import { headlineParts } from './lib/headline.ts';
import { homePath, ogLocales } from './lib/localized-path.ts';
import english from './site-locales/en.ts';
import { chooseLanguage, languages, locale, onLanguage, isLocale, type Locale } from './language.ts';

export type Strings = typeof english;
type Key = keyof Strings;
const catalogs = import.meta.glob<Strings>(['./site-locales/*.ts', '!./site-locales/en.ts'], { import: 'default' });
const listeners = new Set<(labels: Strings) => void>();
let labels: Strings = english;
export function onText(fn: (strings: Strings) => void) {
  listeners.add(fn);
  fn(labels);
}

const select = document.querySelector<HTMLSelectElement>('#language')!;
const error = document.querySelector<HTMLElement>('#translation-error')!;
for (const [key, name] of Object.entries(languages)) {
  const option = new Option(name, key);
  option.lang = key;
  option.dir = 'auto';
  select.add(option);
}
select.parentElement!.hidden = false;
select.addEventListener('change', () => {
  if (!isLocale(select.value)) return;
  error.hidden = true;
  chooseLanguage(select.value);
});

function render(lang: Locale, strings: Strings) {
  labels = strings;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  const wallet = document.querySelector('.wallet-shell');
  if (wallet && location.pathname === '/wallet.html') {
    const url = new URL(location.href);
    if (url.searchParams.has('lang') && url.searchParams.get('lang') !== lang) {
      url.searchParams.set('lang', lang);
      history.replaceState(history.state, '', url);
    }
  }
  const path = homePath(lang);
  if (import.meta.env.PROD) document.querySelectorAll<HTMLAnchorElement>('.site-head a').forEach(link => {
    if (link.pathname !== '/wallet.html') link.href = path + link.hash;
  });
  if (import.meta.env.PROD) document.querySelectorAll<HTMLAnchorElement>('a[data-join]').forEach(link => {
    link.href = path + 'testnet/';
  });
  if (!wallet && import.meta.env.PROD) {
    if (location.pathname !== path) history.replaceState(history.state, '', path + location.search + location.hash);
    document.querySelector<HTMLAnchorElement>('#handover')!.href = path + 'handover/';
    const alternates = Object.values(ogLocales).filter(id => id !== ogLocales[lang]);
    document.querySelector<HTMLMetaElement>('meta[property="og:locale"]')!.content = ogLocales[lang];
    document.querySelectorAll<HTMLMetaElement>('meta[property="og:locale:alternate"]').forEach((meta, index) => {
      meta.content = alternates[index]!;
    });
    const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!;
    canonical.href = new URL(path, canonical.href).href;
    document.querySelector<HTMLMetaElement>('meta[property="og:url"]')!.content = canonical.href;
    document.querySelector<HTMLMetaElement>('meta[name="description"]')!.content = strings.a0;
    document.querySelector<HTMLMetaElement>('meta[property="og:description"]')!.content = strings.intro;
    document.querySelector<HTMLMetaElement>('meta[property="og:title"]')!.content = 'Qubitcent — ' + strings.title;
  }
  if (!wallet) {
    const [start, accent, end] = headlineParts(lang, strings.title);
    const emphasis = document.createElement('em');
    emphasis.textContent = accent;
    document.querySelector('h1')!.replaceChildren(start, emphasis, end);
  }
  document.title = wallet ? strings.wallet + ' · Qubitcent' : 'Qubitcent — ' + strings.title;
  document.querySelectorAll<HTMLElement>('[data-t]').forEach(el => { el.textContent = strings[el.dataset.t as Key]; });
  document.querySelectorAll<HTMLElement>('[data-aria]').forEach(el => { el.setAttribute('aria-label', strings[el.dataset.aria as Key]); });
  for (const fn of listeners) fn(strings);
}

async function applyLanguage(lang: typeof locale): Promise<void> {
  select.value = lang;
  document.querySelector('#current')!.textContent = lang.slice(0, 2).toUpperCase();
  try {
    const strings: Strings = lang === 'en' ? english : await catalogs['./site-locales/' + lang + '.ts']();
    if (lang === locale) render(lang, strings);
  } catch {
    if (lang !== locale) return;
    error.textContent = english.failed;
    error.hidden = false;
    chooseLanguage('en');
  }
}

// Listeners return nothing. A failed catalog load is handled inside applyLanguage.
onLanguage(lang => { void applyLanguage(lang); });
