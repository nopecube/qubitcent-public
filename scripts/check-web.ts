// Check all generated entry points. A failed release build must not leave a green CI job.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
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
for (const [name, original] of [
  ['protocol.txt', 'PROTOCOL.md'], ['launch.txt', 'docs/launch.md'],
  ['license.txt', 'LICENSE'],
]) {
  assert.deepEqual(load(name), readFileSync(join(root, original)));
}
assert.match(load('NOTICE.txt').toString(), /@noble\/post-quantum/);
assert.ok(load('DM-Sans-LICENSE.txt').length > 1000);
assert.ok(load('qubitcent-knot-small.webp').length <= 65_536);
assert.ok(load('qubitcent-knot.webp').length <= 245_760);
assert.ok(readdirSync(join(dist, 'assets')).some(file => /^sign\.worker-.*\.js$/.test(file)));

const rootUrl = 'https://qubitcent.org/';
const sitemap = load('sitemap.xml').toString();
const languageKeys = Object.keys(languages);
assert.equal((sitemap.match(/<loc>/g) ?? []).length, 3 * languageKeys.length);
assert.ok(!sitemap.includes('wallet'));
assert.equal((sitemap.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g) ?? []).length, 3 * languageKeys.length);
assert.equal(new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1])).size, 3 * languageKeys.length);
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
