import { preparation, readPreparation, repo } from './testnet-status.ts';
import { languages, type Locale } from './src/language.ts';
import { escapeText, homePath, locales, metaLinks, catalogUrl } from './discovery.ts';
import type original from './src/testnet/en.ts';
import type english from './src/site-locales/en.ts';

export { preparation };
const form = repo + '/issues/new?template=testnet-operator.yml';

export async function testnet(template: string, lang: Locale, source?: string) {
  const status = source === undefined ? readPreparation() : preparation(source);
  const site: typeof english = (await import(catalogUrl('site-locales', lang))).default;
  const copy: typeof original = (await import(catalogUrl('testnet', lang))).default;
  const values: Record<string, string> = {
    walletUrl: '/wallet.html?lang=' + lang,
    ...site, ...copy, homeLabel: copy.home, home: homePath(lang), code: lang.slice(0, 2).toUpperCase(),
    date: status.reviewed, evidence: status.evidence, count: String(status.independentOperators),
    pending: String(status.pendingValidatorApplications),
    pendingObserverCount: String(status.pendingObserverApplications),
    pendingReviewerCount: String(status.pendingReviewerApplications),
    observers: String(status.verifiedHttpsSources), verified: String(status.verifiedPublicDays), repo, form,
  };
  const links = locales.map(key => '<a lang="' + key + '" hreflang="' + key + '" href="' + homePath(key) + 'testnet/"' +
    (lang === key ? ' aria-current="page"' : '') + '>' + languages[key] + '</a>');
  return template.replace('lang="en"', 'lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"')
    .replace('<!--discovery-->', metaLinks(lang, 'testnet/', copy.title + ' · Qubitcent', copy.intro, copy.intro))
    .replace('<!--languages-->', links.join('\n'))
    .replace(/\{\{(\w+)\}\}/g, (_, key: string) => escapeText(values[key]));
}
