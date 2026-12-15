import { readFileSync } from 'node:fs';
import { languages, type Locale } from './src/language.ts';
import { escapeText, homePath, locales, metaLinks, catalogUrl } from './discovery.ts';
import type original from './src/testnet/en.ts';
import type english from './src/site-locales/en.ts';

const repo = 'https://github.com/nopecube/qubitcent-public';
const form = repo + '/issues/new?template=testnet-operator.yml';

// This is a dated publication record. It has no authority to configure a wallet or open a node.
export function preparation(source: string) {
  const record = JSON.parse(source);
  const { reviewed, independentOperators, verifiedHttpsSources, approvedValidatorKeys } = record;
  const counts = [independentOperators, verifiedHttpsSources, approvedValidatorKeys];
  if (!/^\d{4}-\d\d-\d\d$/.test(reviewed) || new Date(reviewed).toISOString().slice(0, 10) !== reviewed ||
    counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
    record.applications !== 'open' || record.publicConnections !== 'closed' ||
    record.realValue !== false || record.confidentialReportingVerified !== true ||
    record.reportingDrillDate !== '2026-12-14' || reviewed < record.reportingDrillDate ||
    record.verifiedPublicDays !== 0 || record.openingDecision !== null || record.publicChainId !== null ||
    !Array.isArray(record.endpoints) || record.endpoints.length !== 0 ||
    record.evidence !== repo + '/blob/main/docs/testnet-status.md') {
    throw new Error('Review the public testnet status and localized instructions before publishing');
  }
  return record;
}

export async function testnet(template: string, lang: Locale) {
  const status = preparation(readFileSync(new URL('./public/testnet-status.json', import.meta.url), 'utf8'));
  const site: typeof english = (await import(catalogUrl('site-locales', lang))).default;
  const copy: typeof original = (await import(catalogUrl('testnet', lang))).default;
  const values: Record<string, string> = {
    walletUrl: '/wallet.html?lang=' + lang,
    ...site, ...copy, homeLabel: copy.home, home: homePath(lang), code: lang.slice(0, 2).toUpperCase(),
    date: status.reviewed, evidence: status.evidence, count: String(status.independentOperators),
    observers: String(status.verifiedHttpsSources), verified: String(status.verifiedPublicDays), repo, form,
  };
  const links = locales.map(key => '<a lang="' + key + '" hreflang="' + key + '" href="' + homePath(key) + 'testnet/"' +
    (lang === key ? ' aria-current="page"' : '') + '>' + languages[key] + '</a>');
  return template.replace('lang="en"', 'lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"')
    .replace('<!--discovery-->', metaLinks(lang, 'testnet/', copy.title + ' · Qubitcent', copy.intro, copy.intro))
    .replace('<!--languages-->', links.join('\n'))
    .replace(/\{\{(\w+)\}\}/g, (_, key: string) => escapeText(values[key]));
}
