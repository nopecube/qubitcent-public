// Builds the edge worker for the static site from apps/web/dist, so a deployment can be rebuilt and
// checked from a clean checkout. The output is one ES module: apps/web/deploy/handler.js followed
// by the response policy from dist/_headers and every published file with its SHA-256.
//
//   npm run web:build
//   node scripts/site-bundle.ts --out site-worker.js [--keep previous-worker.js] [--commit <sha>]
//
// --keep retains cached scripts, linked media, release records and the host verification file.
// A sibling <out>.manifest.json lists the published hashes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';

/** [content type, sha256, gzip or raw base64, brotli base64 | null when absent]. */
export type AssetRecord = [string, string, string] | [string, string, string, string | null];

const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2',
};
/** Response headers every deployment must carry. */
export const REQUIRED_POLICY = [
  'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy',
  'Cross-Origin-Opener-Policy', 'Strict-Transport-Security', 'Content-Security-Policy',
] as const;

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
}

export function parsePolicy(text: string): Record<string, string> {
  const lines = text.trim().split('\n');
  assert.equal(lines[0], '/*', '_headers must start with a single /* rule');
  const policy = Object.fromEntries(lines.slice(1).map((line) => {
    const i = line.indexOf(': ');
    assert.ok(i > 0, `malformed header line: ${line}`);
    return [line.slice(0, i).trim(), line.slice(i + 2)];
  }));
  assert.deepEqual(Object.keys(policy).sort(), [...REQUIRED_POLICY].sort(), 'unexpected response policy headers');
  return policy;
}

function encode(type: string, bytes: Uint8Array): AssetRecord {
  const hash = sha256(bytes);
  if (bytes.length > 320 && /^(text\/|application\/(xml|json)|image\/svg)/.test(type)) {
    const gzip = gzipSync(bytes, { level: 9 });
    const br = brotliCompressSync(bytes, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT },
    });
    if (gzip.length < bytes.length && br.length < bytes.length) {
      assert.deepEqual(gunzipSync(gzip), Buffer.from(bytes));
      assert.deepEqual(brotliDecompressSync(br), Buffer.from(bytes));
      return [type, hash, gzip.toString('base64'), br.toString('base64')];
    }
  }
  return [type, hash, Buffer.from(bytes).toString('base64')];
}

/** Recovers the asset table from a worker this script produced. */
export function assetsOf(worker: string): Record<string, AssetRecord> {
  const marker = '\nconst assets = ';
  const at = worker.lastIndexOf(marker);
  assert.ok(at >= 0, 'not a site worker');
  return JSON.parse(worker.slice(at + marker.length).trim().replace(/;$/, '')) as Record<string, AssetRecord>;
}

const SECURITY_TXT = '/.well-known/security.txt';
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;

/** RFC 9116: a private contact and an expiry that has not passed and lies at most a year ahead. */
export function checkSecurityTxt(text: string, now: number): void {
  const fields = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z-]+): (.+)$/.exec(line.trim());
    if (m) fields.set(m[1]!.toLowerCase(), [...(fields.get(m[1]!.toLowerCase()) ?? []), m[2]!]);
  }
  assert.ok((fields.get('contact') ?? []).some((v) => v.startsWith('https://')), 'security.txt needs an https Contact');
  const expires = fields.get('expires') ?? [];
  assert.equal(expires.length, 1, 'security.txt needs exactly one Expires');
  const at = Date.parse(expires[0]!);
  assert.ok(Number.isFinite(at) && at > now, 'security.txt has expired: update Expires before publishing');
  assert.ok(at - now <= YEAR_MS, 'security.txt Expires must be at most a year ahead');
  assert.deepEqual(fields.get('canonical'), ['https://qubitcent.org' + SECURITY_TXT], 'security.txt Canonical');
}

// The operator supplies the previous reviewed distribution. Never carry old
// application pages, policies, redirects or network settings into the next one.
function retain(path: string): boolean {
  return /^\/assets\/[\w.-]+$/.test(path) ||
    /^\/media\/[\w.-]+\.(?:png|jpg|webp)$/.test(path) ||
    /^\/releases\/v\d+\.\d+\.\d+(?:-[\w.-]+)?\.json$/.test(path) ||
    /^\/google[a-f0-9]{16}\.html$/.test(path);
}

export function bundleSite(o: { dist: string; handler: string; commit: string; keep?: string; now?: number; gzipBudget?: number }): { worker: string; manifest: Record<string, string> } {
  assert.match(o.commit, /^[\w.-]+$/, 'invalid distribution identifier');
  const policy = parsePolicy(readFileSync(join(o.dist, '_headers'), 'utf8'));
  checkSecurityTxt(readFileSync(join(o.dist, SECURITY_TXT), 'utf8'), o.now ?? Date.now());
  const files: Record<string, AssetRecord> = {};
  for (const path of walk(o.dist).sort()) {
    const rel = relative(o.dist, path).split('\\').join('/');
    if (rel === '_headers') continue;
    const ext = rel.slice(rel.lastIndexOf('.') + 1).toLowerCase();
    const type = TYPES[ext];
    assert.ok(type, `no content type for ${rel}`);
    files['/' + rel] = encode(type, readFileSync(path));
  }
  assert.ok(files['/index.html'] && files['/404.html'], 'dist needs index.html and 404.html');
  if (o.keep !== undefined) {
    // Retain the original bytes. Older bundles only need one compressed form.
    for (const [path, record] of Object.entries(assetsOf(o.keep))) {
      if (!retain(path)) continue;
      const data = Buffer.from(record[2], 'base64');
      const content = record.length === 4 ? gunzipSync(data) : data;
      assert.equal(sha256(content), record[1], 'previous distribution hash mismatch for ' + path);
      if (files[path]) {
        assert.equal(files[path][1], record[1], 'published path changed bytes: ' + path);
        continue;
      }
      files[path] = record.length === 4 ? [record[0], record[1], record[2], null] : record;
    }
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const render = () => `// Qubitcent public distribution ${o.commit}\n${o.handler}\nconst policy = ${JSON.stringify(policy, null, 2)};\nconst assets = ${JSON.stringify(sorted)};\n`;
  let worker = render();
  if (o.gzipBudget !== undefined) {
    const budget = o.gzipBudget;
    assert.ok(Number.isSafeInteger(budget) && budget > 0, 'expected a positive gzip budget in bytes');
    // Remove only redundant Brotli representations. Prefer keeping them on
    // HTML pages and where they save the most bytes per byte of worker size.
    const candidates = Object.entries(sorted).flatMap(([path, asset]) => asset[3]
      ? [{ asset, score: (path.endsWith('.html') ? 1 : 0) + asset[2].length / asset[3].length }] : [])
      .sort((a, b) => a.score - b.score);
    let size = gzipSync(worker).length;
    while (size > budget) {
      assert.ok(candidates.length, 'gzip budget too small even without Brotli');
      let remaining = size - budget;
      while (remaining > 0 && candidates.length) {
        const { asset } = candidates.shift()!;
        remaining -= Math.floor(asset[3]!.length * 0.75);
        asset[3] = null;
      }
      worker = render();
      size = gzipSync(worker).length;
    }
  }
  const manifest = Object.fromEntries(Object.entries(sorted).map(([path, record]) => [path, record[1]]));
  return { worker, manifest };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const value = args[i + 1];
    assert.ok(value && !value.startsWith('--'), 'missing value for ' + name);
    return value;
  };
  const out = option('--out');
  if (out === undefined) throw new Error('usage: node scripts/site-bundle.ts --out <worker.js> [--keep <previous worker.js>] [--commit <sha>] [--gzip-budget <bytes>]');
  const root = resolve(import.meta.dirname, '..');
  const keepPath = option('--keep');
  const budget = option('--gzip-budget');
  const { worker, manifest } = bundleSite({
    dist: join(root, 'apps/web/dist'),
    handler: readFileSync(join(root, 'apps/web/deploy/handler.js'), 'utf8'),
    commit: option('--commit') ?? 'unrecorded',
    gzipBudget: budget === undefined ? undefined : Number(budget),
    keep: keepPath === undefined ? undefined : readFileSync(keepPath, 'utf8'),
  });
  writeFileSync(out, worker);
  writeFileSync(out + '.manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  const compressed = Object.values(assetsOf(worker)).filter((r) => r.length === 4).length;
  console.log(`site worker ${out}: ${Object.keys(manifest).length} files (${compressed} compressed), ${Buffer.byteLength(worker)} bytes, sha256 ${sha256(Buffer.from(worker))}`);
}
