// Check all generated entry points. A failed release build must not leave a green CI job.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { licenseTexts, publicationPaths, renderProposal } from '../apps/web/documents.ts';
import { escapeText } from '../apps/web/discovery.ts';
import { languages } from '../apps/web/src/language.ts';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'apps/web/dist');
const load = (file: string) => readFileSync(join(dist, file));
const headers = load('_headers').toString();
for (const required of ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff', "frame-ancestors 'none'", 'Referrer-Policy: no-referrer',
  'Strict-Transport-Security: max-age=31536000; includeSubDomains']) {
  assert.ok(headers.includes(required), required);
}
// The host serves this page with status 404. It must not be indexed or need inline code.
const notFound = load('404.html').toString();
assert.ok(notFound.includes('<meta name="robots" content="noindex">'));
assert.ok(notFound.includes('href="/404.css"') && notFound.includes('href="/wallet.html"') && notFound.includes('href="/testnet/"'));
assert.doesNotMatch(notFound, /<script|<style|style=/);
// Only machine-readable endpoints may ship plain text on the public site.
assert.deepEqual(readdirSync(dist, { recursive: true, encoding: 'utf8' })
  .map(path => path.replaceAll('\\', '/')).filter(path => path.endsWith('.txt')).sort(),
  ['.well-known/security.txt', 'robots.txt']);
assert.ok(load('qubitcent-knot-small.webp').length <= 65_536);
assert.ok(load('qubitcent-knot.webp').length <= 245_760);
assert.ok(readdirSync(join(dist, 'assets')).some(file => /^sign\.worker-.*\.js$/.test(file)));

const rootUrl = 'https://qubitcent.org/';
const sitemap = load('sitemap.xml').toString();
const languageKeys = Object.keys(languages);
assert.equal((sitemap.match(/<loc>/g) ?? []).length, 3 * languageKeys.length + publicationPaths.length + 1);
assert.ok(!sitemap.includes('wallet'));
const performance = load('network-performance/index.html').toString();
assert.ok(sitemap.includes('<loc>' + rootUrl + 'network-performance/</loc>'));
assert.ok(performance.includes('<link rel="canonical" href="' + rootUrl + 'network-performance/">'));
assert.ok(performance.includes('The 24-hour target was not met'));
assert.ok(sitemap.includes('network-performance/</loc><lastmod>2026-12-29</lastmod>'));
assert.ok(performance.includes('docs/network-performance.json'));
assert.ok(performance.includes('Public connections remain closed'));
const record = JSON.parse(readFileSync(join(root, 'docs/network-performance.json'), 'utf8')) as {
  long: Array<{ run: number, outcome: string, transfers: number, receipts: number, minimumSigners: number,
    recoveries: Array<{ upperMs: number }> }>,
};
for (const trial of record.long) {
  assert.ok(trial.minimumSigners >= 43 && trial.minimumSigners <= 64);
  assert.ok(trial.recoveries.every(cut => cut.upperMs > 0 && cut.upperMs <= 120000));
  if (trial.outcome === 'PASS') {
    assert.equal(trial.transfers, trial.receipts);
    assert.equal(trial.recoveries.length, 3);
  }
  if ([30, 38, 40, 41, 42, 43].includes(trial.run)) {
    const row = performance.split('<th scope="row">' + trial.run + '</th>')[1]?.split('</tr>')[0];
    assert.ok(row && row.includes('<td>' + trial.transfers.toLocaleString('en-US') + '</td><td>' +
      trial.receipts.toLocaleString('en-US') + '</td><td>' + trial.recoveries.length + ' of 3</td>'));
    assert.equal(row.includes('Completed'), trial.outcome === 'PASS');
  }
  if (trial.run === 43) {
    for (const cut of trial.recoveries) assert.ok(performance.includes('value="' + (cut.upperMs / 1000).toFixed(3) + '"'));
  }
}
assert.doesNotMatch(performance, /<script|<style\b|style=/);
assert.ok(load('network-performance/style.css').length > 0);

assert.equal((sitemap.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g) ?? []).length, 3 * languageKeys.length + publicationPaths.length + 1);
assert.equal(new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1])).size, 3 * languageKeys.length + publicationPaths.length + 1);
for (const page of publicationPaths) {
  const url = rootUrl + page + '/';
  const html = load(page + '/index.html').toString();
  assert.ok(sitemap.includes('<loc>' + url + '</loc>'));
  assert.ok(html.includes('<link rel="canonical" href="' + url + '">'));
  assert.ok(html.includes('id="print"') && html.includes('id="chapters"'));
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /<style\b|style=|<script(?![^>]* src="\/assets\/)|<!--document-|noindex|undefined|href="[^"]*\.txt/);
  const anchors = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(anchors).size, anchors.length, page + ' repeated anchor');
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(anchors.includes(id), id);
  if (page === 'protocol' || page === 'launch') {
    const source = page === 'protocol' ? 'PROTOCOL.md' : 'docs/launch.md';
    const doc = renderProposal(readFileSync(join(root, source), 'utf8'), source);
    assert.ok(html.includes(doc.body) && html.includes(doc.title), source);
    assert.ok(doc.chapters.length > 1);
  } else {
    const words = (text: string) => text.replace(/\s+/g, ' ').trim();
    const visible = words(html.replace(/<[^>]+>/g, ' '));
    for (const file of licenseTexts(page === 'notices')) {
      const source: string = page === 'license' ? file.text.slice(file.text.indexOf('\n')) : file.text;
      const plain: string = source.replace(/^# /gm, '').replace(/^-{3,}$/gm, '');
      assert.ok(visible.includes(words(escapeText(plain).replaceAll('>', '&gt;'))), file.title + ' license');
    }
  }
}
assert.ok(load('robots.txt').toString().includes('Sitemap: ' + rootUrl + 'sitemap.xml'));
assert.ok(load('qubitcent.jpg').length <= 204_800);
const route = (key: string) => key === 'en' ? '' : key + '/';
for (const lang of [...languageKeys, 'wallet']) {
  const wallet = lang === 'wallet';
  const page = wallet ? 'wallet.html' : route(lang) + 'index.html';
  const html = load(page).toString();
  if (wallet) {
    assert.ok(html.includes('href="/testnet/" data-join'));
    assert.match(html, /<html lang="en">/);
    assert.ok(html.includes('<meta name="robots" content="noindex">'));
  } else {
    assert.doesNotMatch(html, /href="[^"]*\.txt/);
    for (const path of ['protocol', 'launch', 'license']) assert.ok(html.includes('href="/' + path + '/"'));
    const url = rootUrl + route(lang);
    assert.ok(html.includes('<html lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"'));
    const joinUrl = url + 'testnet/';
    const joinPage = load(route(lang) + 'testnet/index.html').toString();
    for (const content of [html, joinPage]) {
      assert.equal(content.split('href="https://bitcointalk.org/index.php?topic=5602770.0"').length, 2);
      assert.match(content, /id="discussion">\s*<p[^>]*>[^<]+<\/p>\s*<a [^>]*hreflang="en"[^>]*>[^<]*Bitcointalk[^<]*<\/a>/);
    }
    assert.ok(html.includes('href="/' + route(lang) + 'testnet/" data-join'));
    assert.ok(sitemap.includes('<loc>' + joinUrl + '</loc>'));
    assert.ok(joinPage.includes('rel="canonical" itemprop="url" href="' + joinUrl + '"'));
    assert.ok(joinPage.includes('property="og:url" content="' + joinUrl + '"'));
    assert.ok(joinPage.includes('<html lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"'));
    assert.match(joinPage, /connect-src 'none'/);
    assert.doesNotMatch(joinPage, /unsafe-inline|unsafe-eval|<script|<style\b|\{\{|undefined|noindex/);
    assert.ok(joinPage.includes('https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml'));
    assert.ok(gzipSync(joinPage).length < 10_240);
    const plan = load(route(lang) + 'handover/index.html').toString();
    assert.ok(html.includes('href="/' + route(lang) + 'handover/"'));
    assert.ok(!html.includes('community.txt'));
    assert.ok(html.includes('id="operators"') && html.includes('href="#operators"'));
    assert.ok(html.includes('https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml'));
    assert.match(html, /data-t="opWatch">[^<]+<\/li>/);
    assert.ok(sitemap.includes('<loc>' + url + 'handover/</loc>'));
    assert.ok(plan.includes('rel="canonical" itemprop="url" href="' + url + 'handover/"'));
    assert.ok(plan.includes('<html lang="' + lang + '"'));
    assert.match(plan, /connect-src 'none'/);
    assert.doesNotMatch(plan, /unsafe-inline|unsafe-eval|<script|<style\b|\{\{|undefined|noindex/);
    assert.equal((plan.match(/<article id="step-/g) ?? []).length, 4);
    assert.ok(plan.includes('Nopecube') && plan.includes('MIT'));
    assert.ok(sitemap.includes('<loc>' + url + '</loc>'));
    assert.ok(html.includes('rel="canonical" itemprop="url" href="' + url + '"'));
    assert.ok(html.includes('property="og:url" content="' + url + '"'));
    assert.ok(html.includes('property="og:image" content="' + rootUrl + 'qubitcent.jpg"'));
    assert.doesNotMatch(html, /noindex|<!--discovery-->|<!--traffic-bars-->|data-t="\w+"><\//);
    assert.match(html, /791.55 MB[\s\S]+530.87 MB/);
    assert.ok(html.includes('itemtype="https://schema.org/Dataset"'));
    for (const key of [...languageKeys, 'x-default']) {
      const address = key === 'x-default' ? rootUrl : rootUrl + route(key);
      assert.ok(joinPage.includes('hreflang="' + key + '" href="' + address + 'testnet/"'));
      assert.ok(plan.includes('hreflang="' + key + '" href="' + address + 'handover/"'));
      assert.ok(html.includes('hreflang="' + key + '" href="' + address + '"'));
    }
  }
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'none'; script-src 'self'/);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|<script(?![^>]* src=)|<style\b|<!--header-->|>undefined</);
  assert.match(html, !wallet ? /connect-src 'none'/ : /worker-src 'self'/);
  const files = new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map(m => m[1]));
  assert.ok(files.size, page);
  const size = [...files].reduce((sum, file) => sum + gzipSync(load(file)).length, 0);
  // The wallet budget leaves about 4% above the 15 December 2026 build (110.1 KB). Post-quantum
  // signing and verification, and scrypt for backups, load later from their own chunks and never count here.
  const limit = !wallet ? 12_288 : 117_760;
  assert.ok(size <= limit, page + ' exceeds initial JS budget');
  if (wallet) {
    const lazy = readdirSync(join(dist, 'assets')).filter(file => /^wallet-crypto-.*\.js$/.test(file));
    assert.equal(lazy.length, 1, 'post-quantum code is a separate chunk');
    assert.ok(![...files].some(file => file.includes('wallet-crypto-')), 'the wallet page does not preload post-quantum code');
  }
  if (lang === 'en' || wallet) console.log(page + ' initial JS ' + size + ' bytes gzip, budget ' + limit);
}
