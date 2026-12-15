import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { documentPage, publicationPaths, renderProposal } from '../documents.ts';
import { sitemap } from '../discovery.ts';

const load = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const template = load('../protocol/index.html');
const github = 'https://github.com/nopecube/qubitcent-public/blob/main/';

test('the reader publishes one canonical English edition per document with real section targets', () => {
  assert.deepEqual(publicationPaths, ['protocol', 'launch', 'license', 'notices']);
  for (const key of publicationPaths) {
    const html = documentPage(template, key);
    const url = 'https://qubitcent.org/' + key + '/';
    assert.ok(html.includes('rel="canonical" href="' + url + '"'));
    assert.equal(sitemap.split('<loc>' + url + '</loc>').length, 2);
    assert.equal(html.split('aria-current="page"').length, 2);
    assert.ok(html.includes('href="/' + key + '/" aria-current="page"'));
    assert.doesNotMatch(html, /href="[^"]*\.txt|<!--document-|<style| style=| download\b/);
    assert.ok(html.includes('<button hidden type="button" id="print">'));
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.equal(html.split(' id="' + id + '"').length, 2, key + ' ' + id);
    }
  }
});

test('the publication keeps every section, table, code sample and reference in its source context', () => {
  for (const [file, key] of [['PROTOCOL.md', 'protocol'], ['docs/launch.md', 'launch']] as const) {
    const raw = load('../../../' + file);
    const doc = renderProposal(raw, file);
    const html = documentPage(template, key);
    assert.ok(html.includes(doc.body));
    assert.equal(doc.chapters.length, raw.match(/^## /gm)?.length);
    assert.equal(doc.body.split('<h3 ').length - 1, raw.match(/^### /gm)?.length ?? 0);
    assert.equal(doc.body.split('<table>').length - 1, raw.match(/^\|[-:]+\|/gm)?.length ?? 0);
    assert.equal(doc.body.split('<pre>').length - 1, raw.match(/^```text/gm)?.length ?? 0);
    for (const [, ref] of raw.matchAll(/\]\(([^)]+)\)/g)) {
      const href = ref.startsWith('https://') ? ref : github + (key === 'launch' ? 'docs/' : '') + ref;
      assert.ok(html.includes('href="' + href + '"'), ref);
    }
  }
});

test('reader links remain unambiguous and only publication markup is rendered', () => {
  const render = (body: string) => renderProposal('# Proposal\n\n' + body, 'PROTOCOL.md');
  assert.throws(() => render('## A\n\n## A'), /Unexpected heading/);
  assert.throws(() => render('<i>Plain text only</i>'), /Unexpected HTML/);
  assert.throws(() => render('[Draft](../Draft.md)'), /Unexpected document link/);
  assert.throws(() => render('![Figure](figure.png)'), /Unexpected image/);
});

test('original MIT and font license wording survives reflow and the legacy font anchor resolves', () => {
  const words = (s: string) => s.replace(/\s+/g, ' ').trim();
  const html = documentPage(template, 'notices');
  const text = words(html.replace(/<[^>]+>/g, ' ').replaceAll('&amp;', '&').replaceAll('&quot;', '"'));
  assert.match(html, /<h2 id="dm-sans">/);
  assert.ok(text.includes(words(load('../../../LICENSE'))));
  assert.ok(text.includes(words(load('../licenses/DM-Sans-LICENSE.txt').replace(/^-{3,}$/gm, ''))));
  for (const pkg of ['react', 'react-dom', 'scheduler', '@noble/ciphers', '@noble/curves', '@noble/hashes', '@noble/post-quantum', 'vite']) {
    assert.ok(html.includes('>' + pkg + '</a></h2>'), pkg);
  }
});
