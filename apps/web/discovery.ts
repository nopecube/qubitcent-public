import { readPreparation } from './testnet-status.ts';
import { headlineParts } from './src/lib/headline.ts';
import { illustrate } from './illustrations.ts';
import { readFileSync } from 'node:fs';
import { languages, type Locale } from './src/language.ts';
import { homePath, ogLocales } from './src/lib/localized-path.ts';
import type english from './src/site-locales/en.ts';

const origin = 'https://qubitcent.org';
const locales = Object.keys(languages) as Locale[];
const address = (lang: Locale) => origin + homePath(lang);
const alternate = (code: string, url: string) => '<link rel="alternate" hreflang="' + code + '" href="' + url + '">';
export const escapeText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

// Vite may evaluate its bundled config in node_modules/.vite-temp. Resolve the
// TypeScript catalogs against their original module URL on every platform.
export function catalogUrl(directory: 'site-locales' | 'handover' | 'testnet', lang: Locale) {
  return new URL('./src/' + directory + '/' + lang + '.ts', import.meta.url).href;
}

export function fillText(html: string, labels: typeof english) {
  return html.replace(/data-t="(\w+)">/g, (_, key: keyof typeof english) => 'data-t="' + key + '">' + escapeText(labels[key]))
    .replace(/data-aria="(\w+)"/g, (_, key: keyof typeof english) => 'data-aria="' + key + '" aria-label="' + escapeText(labels[key]) + '"');
}

// Use one linear scale for both revisions. The segments exclude transport overhead.
function trafficBars(labels: typeof english) {
  const report = JSON.parse(readFileSync(new URL('./public/research.json', import.meta.url), 'utf8'));
  const { before, candidate } = report.separateRecoveryTrial;
  const scale = 1000 / Math.max(before.measuredPayloadBytes, candidate.measuredPayloadBytes);
  return [before, candidate].map(row => {
    const split = (row.snapshotBodyBytes * scale).toFixed(2);
    const peers = (row.p2pInBytes * scale).toFixed(2);
    const mb = (row.measuredPayloadBytes / 1e6).toFixed(2);
    const snapshotMB = (row.snapshotBodyBytes / 1e6).toFixed(2);
    const peerMB = (row.p2pInBytes / 1e6).toFixed(2);
    const breakdown = escapeText(labels.snapshot) + ' ' + snapshotMB + ' MB, ' + escapeText(labels.peerData) + ' ' + peerMB + ' MB';
    return '<div class="measure" dir="ltr"><span>' + row.commit.slice(0, 7) + '</span><span>' + mb + ' MB</span></div>' +
      '<svg viewBox="0 0 1000 16" preserveAspectRatio="none" role="img" data-snapshot="' + snapshotMB + '" data-peers="' + peerMB + '" aria-label="' + breakdown + '">' +
      '<rect width="' + split + '" height="16"/><rect x="' + split + '" width="' + peers + '" height="16"/></svg>';
  }).join('\n');
}

export function metaLinks(lang: Locale, suffix: string, name: string, description: string, social: string) {
  const title = escapeText(name);
  const url = address(lang) + suffix;
  return [
    '<title>' + title + '</title>',
    '<link rel="canonical" itemprop="url" href="' + url + '">',
    ...locales.map(key => alternate(key, address(key) + suffix)), alternate('x-default', address('en') + suffix),
    '<meta property="og:url" content="' + url + '">',
    '<meta property="og:locale" content="' + ogLocales[lang] + '">',
    ...locales.filter(key => key !== lang).map(key => '<meta property="og:locale:alternate" content="' + ogLocales[key] + '">'),
    '<meta property="og:title" content="' + title + '">',
    '<meta property="og:description" content="' + escapeText(social) + '">',
    '<meta name="description" itemprop="description" content="' + escapeText(description) + '">',
  ].join('\n    ');
}

// Render the same catalog used by the language switcher, including on a script-free first visit.
export async function overview(template: string, lang: Locale) {
  const labels: typeof english = (await import(catalogUrl('site-locales', lang))).default;
  const [first, focus, end] = headlineParts(lang, labels.title).map(escapeText);
  const status = readPreparation();
  const html = illustrate(template)
    .replaceAll('{{reviewed}}', status.reviewed)
    .replace('{{statusEvidence}}', escapeText(status.evidence))
    .replace('{{days}}', String(status.verifiedPublicDays))
    .replace('{{keys}}', String(status.approvedValidatorKeys))
    .replace('{{sources}}', String(status.verifiedHttpsSources))
    .replace('<!--headline-->', first + '<em>' + focus + '</em>' + end)
    .replace('lang="en"', 'lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"')
    .replace('<!--traffic-bars-->', trafficBars(labels))
    .replace('<!--discovery-->', metaLinks(lang, '', 'Qubitcent — ' + labels.title, labels.a0, labels.intro))
    .replaceAll('href="/testnet/"', 'href="' + homePath(lang) + 'testnet/"')
    .replace('href="/handover/"', 'href="' + homePath(lang) + 'handover/"')
    .replace(/href="\/(?=["#])/g, 'href="' + homePath(lang))
    .replace('>EN</span>', '>' + lang.slice(0, 2).toUpperCase() + '</span>');
  return fillText(html, labels);
}

// Only update this date for material changes to the public pages, never on each build.
const pageRevision = { '': '2026-12-29', 'handover/': '2026-12-13', 'testnet/': readPreparation().reviewed };
export const sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  locales.flatMap(lang => Object.entries(pageRevision).map(([path, date]) => '  <url><loc>' + address(lang) + path + '</loc><lastmod>' + date + '</lastmod></url>')).join('\n') + '\n' +
  ['protocol', 'launch', 'license', 'notices', 'network-performance'].map(key => '  <url><loc>' + origin + '/' + key + '/</loc><lastmod>' + (key === 'network-performance' ? '2026-12-30' : '2026-12-15') + '</lastmod></url>').join('\n') + '\n</urlset>\n';
export { locales, homePath, ogLocales };
