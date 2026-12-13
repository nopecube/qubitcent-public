import type { Locale } from '../language.ts';

export function homePath(lang: Locale) {
  return lang === 'en' ? '/' : '/' + lang + '/';
}
