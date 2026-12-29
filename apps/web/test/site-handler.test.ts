// The edge worker built by scripts/site-bundle.ts, exercised against a small synthetic site.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { assetsOf, bundleSite, checkSecurityTxt, parsePolicy } from '../../../scripts/site-bundle.ts';

const HANDLER = readFileSync(join(import.meta.dirname, '../deploy/handler.js'), 'utf8');
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; worker-src 'self'; frame-ancestors 'none'";
const HEADERS = ['/*', '  X-Content-Type-Options: nosniff', '  X-Frame-Options: DENY', '  Referrer-Policy: no-referrer',
  '  Permissions-Policy: camera=()', '  Cross-Origin-Opener-Policy: same-origin',
  '  Strict-Transport-Security: max-age=31536000; includeSubDomains', `  Content-Security-Policy: ${CSP}`, ''].join('\n');
const SCRIPT = 'console.log("qubitcent");\n'.repeat(40);

const dist = mkdtempSync(join(tmpdir(), 'qc-site-'));
after(() => rmSync(dist, { recursive: true, force: true }));
const put = (path: string, body: string): void => {
  mkdirSync(join(dist, path, '..'), { recursive: true });
  writeFileSync(join(dist, path), body);
};
put('_headers', HEADERS);
put('index.html', '<!doctype html><title>Home</title>' + ' '.repeat(400));
put('wallet.html', '<!doctype html><title>Wallet</title>');
put('404.html', '<!doctype html><title>Page not found</title>');
put('testnet/index.html', '<!doctype html><title>Testnet</title>');
for (const page of ['protocol', 'launch', 'license', 'notices', 'handover']) {
  put(page + '/index.html', '<!doctype html><title>' + page + '</title>');
}
const ROBOTS = 'User-agent: *\nAllow: /\n\nSitemap: https://qubitcent.org/sitemap.xml\n';
put('robots.txt', ROBOTS);
put('assets/app-abc123.js', SCRIPT);
put('mark.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
const NOW = Date.parse('2026-12-15T00:00:00Z');
const SECURITY = ['Contact: https://github.com/nopecube/qubitcent-public/security/advisories/new',
  'Expires: 2027-06-30T00:00:00.000Z', 'Canonical: https://qubitcent.org/.well-known/security.txt', ''].join('\n');
put('.well-known/security.txt', SECURITY);

type Worker = { fetch(request: Request): Response | Promise<Response> };
async function load(worker: string): Promise<Worker> {
  const module = await import(`data:text/javascript;base64,${Buffer.from(worker).toString('base64')}`) as { default: Worker };
  return module.default;
}
const site = bundleSite({ dist, handler: HANDLER, commit: 'test', now: NOW });
const worker = await load(site.worker);
const get = (path: string, init: RequestInit & { encoding?: string } = {}) => worker.fetch(new Request('https://qubitcent.org' + path, {
  ...init, headers: { 'Accept-Encoding': init.encoding ?? 'identity', ...(init.headers as Record<string, string> | undefined) },
}));

test('site worker: documents carry the full policy, HSTS and revalidation', async () => {
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.match(home.headers.get('content-security-policy')!, /connect-src 'none'/, 'pages other than the wallet cannot connect anywhere');
  assert.match(home.headers.get('content-security-policy')!, /worker-src 'none'/);
  assert.equal(home.headers.get('cache-control'), 'public, max-age=0, must-revalidate, no-transform');
  assert.match(await home.text(), /<title>Home<\/title>/);
  const wallet = await get('/wallet.html');
  assert.match(wallet.headers.get('content-security-policy')!, /connect-src 'self' https:/, 'the wallet keeps its connect policy');
});

test('site worker: unknown paths get the 404 page with status 404 and no caching', async () => {
  for (const path of ['/missing', '/missing.html', '/testnet/missing/']) {
    const r = await get(path);
    assert.equal(r.status, 404, path);
    assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
    assert.match(r.headers.get('content-security-policy')!, /connect-src 'none'/);
    assert.match(await r.text(), /Page not found/);
  }
  const head = await get('/missing', { method: 'HEAD' });
  assert.equal(head.status, 404);
  assert.equal(await head.text(), '');
  const tag = (await get('/404.html')).headers.get('etag')!;
  assert.equal((await get('/missing', { headers: { 'If-None-Match': tag } })).status, 404, 'a 404 never becomes 304');
});

test('site worker: missing assets and data calls cannot turn into page responses', async () => {
  for (const path of ['/assets/gone.js', '/missing.json', '/api/blocks', '/rpc/status', '/.well-known/unknown']) {
    const r = await get(path);
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
    assert.match(r.headers.get('content-type')!, /^text\/plain/);
    assert.equal(await r.text(), 'Not found\n');
    assert.equal(await (await get(path, { method: 'HEAD' })).text(), '');
  }
  const data = await get('/status', { headers: { Accept: 'application/json' } });
  assert.equal(data.status, 404);
  assert.equal(await data.text(), 'Not found\n');
});

test('site worker: hashed assets are immutable and negotiate brotli, gzip or identity', async () => {
  const br = await get('/assets/app-abc123.js', { encoding: 'br, gzip' });
  assert.equal(br.headers.get('content-encoding'), 'br');
  assert.equal(br.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString(), SCRIPT);
  const gzip = await get('/assets/app-abc123.js', { encoding: 'gzip' });
  assert.equal(gzip.headers.get('content-encoding'), 'gzip');
  assert.equal(gunzipSync(Buffer.from(await gzip.arrayBuffer())).toString(), SCRIPT);
  const plain = await get('/assets/app-abc123.js');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), SCRIPT);
  assert.notEqual(br.headers.get('etag'), gzip.headers.get('etag'), 'an ETag is never shared across encodings');
  assert.equal((await get('/assets/app-abc123.js', { encoding: 'identity;q=0' })).status, 406);
  const gzipTag = gzip.headers.get('etag')!;
  assert.ok(gzipTag.startsWith('W/'));
  assert.equal((await get('/assets/app-abc123.js', { encoding: 'gzip', headers: { 'If-None-Match': gzipTag } })).status, 304);
  assert.equal((await get('/assets/app-abc123.js', { headers: { 'If-None-Match': gzipTag } })).status, 200);
  const etag = plain.headers.get('etag')!;
  assert.ok(!etag.startsWith('W/'));
  assert.equal((await get('/assets/app-abc123.js', { headers: { 'If-None-Match': etag } })).status, 304);
});

test('site worker: aliases, directory paths and methods redirect or refuse', async () => {
  const alias = await worker.fetch(new Request('https://www.qubitcent.org/wallet.html?lang=tr'));
  assert.equal(alias.status, 308);
  assert.equal(alias.headers.get('location'), 'https://qubitcent.org/wallet.html?lang=tr');
  for (const [path, location] of [['/testnet', '/testnet/'], ['/testnet/index.html', '/testnet/'], ['/community.txt', '/handover/']]) {
    const r = await get(path);
    assert.equal(r.status, 308, path);
    assert.equal(r.headers.get('location'), 'https://qubitcent.org' + location);
  }
  const post = await get('/', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('site worker: legacy document URLs reach HTML in a single hop on every host', async () => {
  const hosts = ['qubitcent.org', 'www.qubitcent.org', 'qubitcent.com', 'www.qubitcent.com', 'qubitcent.net', 'www.qubitcent.net'];
  const query = '?ref=docs%2Fv1&lang=tr';
  for (const [path, page, fragment = ''] of [
    ['/protocol.txt', '/protocol/'], ['/launch.txt', '/launch/'], ['/license.txt', '/license/'],
    ['/NOTICE.txt', '/notices/'], ['/DM-Sans-LICENSE.txt', '/notices/', '#dm-sans'], ['/community.txt', '/handover/'],
  ]) {
    for (const host of hosts) {
      for (const method of ['GET', 'HEAD']) {
        const request = new Request('https://' + host + path + query, { method });
        const r = await worker.fetch(request);
        assert.equal(r.status, 308, request.url);
        assert.equal(r.headers.get('location'), 'https://qubitcent.org' + page + query + fragment);
        assert.equal(r.headers.get('cache-control'), 'no-store');
        assert.equal(await r.text(), '');
      }
    }
    const target = await get(page + query);
    assert.equal(target.status, 200);
    assert.equal(target.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(target.headers.get('content-security-policy')!, /connect-src 'none'/);
  }
  assert.equal((await get('/launch.txt', { method: 'POST' })).status, 405);
  assert.equal((await get('/unknown.txt')).status, 404);
});

test('site bundle: output is deterministic, keeps earlier hashed assets and lists every hash', async () => {
  assert.equal(bundleSite({ dist, handler: HANDLER, commit: 'test', now: NOW }).worker, site.worker, 'same input, same bytes');
  const previous = assetsOf(site.worker);
  const earlier = { ...previous, '/assets/old-999.js': previous['/assets/app-abc123.js']! };
  const prior = site.worker.replace(/\nconst assets = .*;\n$/s, `\nconst assets = ${JSON.stringify(earlier)};\n`);
  const next = bundleSite({ dist, handler: HANDLER, commit: 'next', keep: prior, now: NOW });
  const kept = assetsOf(next.worker)['/assets/old-999.js']!;
  assert.equal(kept[1], previous['/assets/app-abc123.js']![1], 'the earlier asset keeps its hash');
  assert.equal(kept[3], null, 'only one compressed form of an earlier asset is kept');
  assert.equal(assetsOf(next.worker)['/missing.html'], undefined);
  assert.equal((await (await load(next.worker)).fetch(new Request('https://qubitcent.org/assets/old-999.js'))).status, 200);
  assert.deepEqual(Object.keys(next.manifest), Object.keys(assetsOf(next.worker)));
  assert.match(site.manifest['/index.html']!, /^[0-9a-f]{64}$/);
});

test('site bundle: retained scripts with different imports share storage across releases', async () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const tail = Array.from({ length: 1200 }, (_, i) => '//' + hash(String(i)) + '\n').join('');
  const sources = ['abc', 'def', 'xyz'].map(id => ['/assets/old-' + id + '.js', 'import "./' + id + '.js";\n' + tail]);
  const previous = Object.fromEntries(sources.map(([path, text]) =>
    [path, ['text/javascript', hash(text), gzipSync(text).toString('base64'), null]]));
  const options = { dist, handler: HANDLER, commit: 'next', keep: '\nconst assets = ' + JSON.stringify(previous) + ';', now: NOW };
  const basic = bundleSite(options);
  const gzipBudget = Math.floor(gzipSync(basic.worker).length / 2);
  const next = bundleSite({ ...options, gzipBudget });
  assert.ok(gzipSync(next.worker).length <= gzipBudget);
  assert.deepEqual(next.manifest, basic.manifest);
  assert.equal(bundleSite({ ...options, gzipBudget, keep: next.worker }).worker, next.worker);
  const retained = assetsOf(next.worker);
  const instance = await load(next.worker);
  for (const [path, text] of sources) {
    assert.equal(retained[path][1], hash(text));
    const request = new Request('https://qubitcent.org' + path);
    assert.equal(await (await instance.fetch(request)).text(), text);
    request.headers.set('Accept-Encoding', 'gzip');
    const response = await instance.fetch(request);
    assert.equal(response.headers.get('Content-Encoding'), 'gzip');
    assert.equal(gunzipSync(Buffer.from(await response.arrayBuffer())).toString(), text);
  }
});

test('site bundle: reads legacy shared script tables without executing the previous worker', () => {
  const path = '/assets/archived.js';
  const gzip = gzipSync(SCRIPT).toString('base64');
  const hash = createHash('sha256').update(SCRIPT).digest('hex');
  const old = { [path]: ['text/javascript', hash, gzip.slice(0, 8), null] };
  const shared = [[gzip.slice(8, -12), [[path, gzip.slice(-12)]]]];
  const keep = '\nconst assets = ' + JSON.stringify(old) + ';\nconst sharedScripts = ' + JSON.stringify(shared) +
    ';\nthrow new Error("untrusted archived code");\n';
  const next = bundleSite({ dist, handler: HANDLER, commit: 'next', keep, now: NOW, gzipBudget: 100_000 });
  assert.equal(next.manifest[path], hash);
  assert.equal(gunzipSync(Buffer.from(assetsOf(next.worker)[path][2], 'base64')).toString(), SCRIPT);
});

test('site bundle: shifted imports, internal edits and different endings retain exact archived bytes', async () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const section = (name: string) => Array.from({ length: 1300 }, (_, i) => '//' + hash(name + i) + '\n').join('');
  const [a, b] = [section('a'), section('b')];
  const sources = ['x', 'longer', 'another-build'].map(id => [
    '/assets/old-' + id + '.js', 'import "./' + id + '.js";\n' + a + '//' + id + '\n' + b + '//' + id,
  ]);
  const records = Object.fromEntries(sources.map(([path, text]) =>
    [path, ['text/javascript', hash(text), gzipSync(text).toString('base64'), null]]));
  const input = { dist, handler: HANDLER, commit: 'next', keep: '\nconst assets = ' + JSON.stringify(records) + ';', now: NOW };
  const original = bundleSite(input);
  const gzipBudget = Math.floor(gzipSync(original.worker).length * 0.6);
  const next = bundleSite({ ...input, gzipBudget });
  assert.ok(gzipSync(next.worker).length <= gzipBudget);
  assert.deepEqual(next.manifest, original.manifest);
  assert.equal(bundleSite({ ...input, gzipBudget, keep: next.worker }).worker, next.worker);
  const instance = await load(next.worker);
  const parsed = assetsOf(next.worker);
  for (const [path, text] of sources) {
    const request = new Request('https://qubitcent.org' + path, { headers: { 'Accept-Encoding': 'gzip' } });
    const response = await instance.fetch(request);
    const gzip = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(gzip.toString('base64'), parsed[path][2]);
    assert.equal(gunzipSync(gzip).toString(), text);
  }
});

test('site bundle: the response policy must be complete', () => {
  assert.throws(() => parsePolicy(HEADERS.replace(/  Strict-Transport-Security[^\n]*\n/, '')), /unexpected response policy/);
  assert.throws(() => parsePolicy(HEADERS.replace('/*', '/wallet.html')), /single \/\* rule/);
  assert.equal(parsePolicy(HEADERS)['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
});

test('site bundle: keep published media, versioned release records and ownership proof only at known paths', async () => {
  const base = assetsOf(site.worker);
  const record = base['/assets/app-abc123.js']!;
  const kept = ['/media/qbct-trial-202612.png', '/releases/v0.1.0-research.1.json', '/google1234567890abcdef.html'];
  const dropped = ['/wallet-old.html', '/media/demo.html', '/releases/current.html', '/googleother.html', '/testnet-old.json'];
  const prior = '\nconst assets = ' + JSON.stringify(Object.fromEntries([...kept, ...dropped].map(path => [path, record]))) + ';';
  const out = bundleSite({ dist, handler: HANDLER, commit: 'next', keep: prior, now: NOW });
  const instance = await load(out.worker);
  for (const path of kept) {
    assert.equal(out.manifest[path], record[1]);
    const response = await instance.fetch(new Request('https://qubitcent.org' + path));
    assert.equal(await response.text(), SCRIPT);
  }
  for (const path of dropped) assert.equal(out.manifest[path], undefined);
  const altered = prior.replace(record[1], '0'.repeat(64));
  assert.throws(() => bundleSite({ dist, handler: HANDLER, commit: 'next', keep: altered, now: NOW }), /hash mismatch/);
});

test('site bundle: a small worker budget preserves every file and its gzip or identity representation', async () => {
  const gzipBudget = gzipSync(site.worker).length - 1;
  const input = { dist, handler: HANDLER, commit: 'test', now: NOW, gzipBudget };
  const next = bundleSite(input);
  assert.ok(gzipSync(next.worker).length <= gzipBudget);
  assert.deepEqual(next.manifest, site.manifest);
  assert.equal(next.worker, bundleSite(input).worker);
  const compact = await load(next.worker);
  for (const [path, record] of Object.entries(assetsOf(next.worker))) {
    const plain = await compact.fetch(new Request('https://qubitcent.org' + path));
    if (plain.status === 308) continue;
    assert.equal(plain.status, 200);
    assert.equal(await plain.text(), await (await get(path)).text());
    if (record.length === 4) {
      const r = await compact.fetch(new Request('https://qubitcent.org' + path, { headers: { 'Accept-Encoding': 'gzip' } }));
      assert.equal(gunzipSync(Buffer.from(await r.arrayBuffer())).toString(), await (await get(path)).text());
    }
  }
  assert.throws(() => bundleSite({ ...input, gzipBudget: 1 }), /budget too small/);
});

test('site worker: robots.txt and security.txt stay plain text and unhashed images are reused for a day', async () => {
  for (const [path, body] of [['/robots.txt', ROBOTS], ['/.well-known/security.txt', SECURITY]]) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(await response.text(), body);
  }
  assert.equal((await get('/mark.svg')).headers.get('cache-control'), 'public, max-age=86400, no-transform');
});

test('site bundle: security.txt must name a contact and must not be expired or too far ahead', () => {
  assert.doesNotThrow(() => checkSecurityTxt(SECURITY, NOW));
  assert.throws(() => checkSecurityTxt(SECURITY, Date.parse('2027-07-01T00:00:00Z')), /expired/);
  assert.throws(() => checkSecurityTxt(SECURITY.replace('2027-06-30', '2028-06-30'), NOW), /at most a year/);
  assert.throws(() => checkSecurityTxt(SECURITY.replace(/^Contact.*\n/, ''), NOW), /Contact/);
  assert.throws(() => checkSecurityTxt(SECURITY + 'Expires: 2027-01-01T00:00:00Z\n', NOW), /exactly one Expires/);
  assert.throws(() => checkSecurityTxt(SECURITY.replace('qubitcent.org', 'example.org'), NOW), /Canonical/);
});

test('site bundle: current styles and scripts reuse archived ranges without losing either version', async () => {
  const shared = Array.from({ length: 3600 }, (_, i) =>
    createHash('sha256').update('range-' + i).digest('hex')).join('\n');
  const changes = ['js', 'css'].map((ext, i) => ({
    path: 'assets/now.' + ext, old: '/assets/prior.' + ext,
    before: 'start-' + i + shared.slice(i * 95000, i * 95000 + 120000) + '-old',
    after: 'new-prefix-' + i + shared.slice(i * 95000, i * 95000 + 120000) + '-changed',
  }));
  const root = mkdtempSync(join(tmpdir(), 'qc-site-assets-'));
  try {
    mkdirSync(join(root, 'assets'));
    for (const file of ['index.html', '404.html', '_headers', '.well-known/security.txt']) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), readFileSync(join(dist, file)));
    }
    const records = Object.fromEntries(changes.map(({ path, old, before, after }) => {
      writeFileSync(join(root, path), after);
      return [old, [path.endsWith('.css') ? 'text/css' : 'text/javascript',
        createHash('sha256').update(before).digest('hex'), gzipSync(before).toString('base64'), null]];
    }));
    const input = { dist: root, handler: HANDLER, commit: 'next', now: NOW,
      keep: '\nconst assets = ' + JSON.stringify(records) + ';' };
    const full = bundleSite(input);
    const gzipBudget = Math.floor(gzipSync(full.worker).length * 0.58);
    const packed = bundleSite({ ...input, gzipBudget });
    assert.deepEqual(packed.manifest, full.manifest);
    assert.ok(gzipSync(packed.worker).length <= gzipBudget);
    assert.equal(bundleSite({ ...input, keep: packed.worker, gzipBudget }).worker, packed.worker);
    const instance = await load(packed.worker);
    for (const { path, old, before, after } of changes) {
      for (const [key, original] of [[old, before], ['/' + path, after]]) {
        const request = new Request('https://qubitcent.org' + key, { headers: { 'Accept-Encoding': 'gzip' } });
        const response = await instance.fetch(request);
        assert.equal(response.status, 200);
        assert.equal(gunzipSync(Buffer.from(await response.arrayBuffer())).toString(), original);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
