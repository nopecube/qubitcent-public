import type { Locale } from '../language.ts';

export function homePath(lang: Locale) {
  return lang === 'en' ? '/' : '/' + lang + '/';
}

/** Open Graph locales (language_TERRITORY) for the published translations. */
export const ogLocales: Readonly<Record<Locale, string>> = {
  en: 'en_US', es: 'es_ES', fr: 'fr_FR', de: 'de_DE', pt: 'pt_BR', ru: 'ru_RU', ar: 'ar_AR', hi: 'hi_IN',
  'zh-Hans': 'zh_CN', ja: 'ja_JP', ko: 'ko_KR', id: 'id_ID', tr: 'tr_TR',
};
