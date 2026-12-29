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
import { brotliCompressSync, brotliDecompressSync, constants, deflateRawSync, gunzipSync, gzipSync } from 'node:zlib';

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

type LegacyScripts = [body: string, copies: [path: string, trailer: string][]][];
type SharedScripts = { blocks: string[]; copies: [path: string, ids: number[], trailer: string][] };
const SHARED = '\nconst sharedScripts = ';

// Content-defined boundaries resynchronize after an edit anywhere in a script.
// Gear's left shift forgets bytes older than 32 positions. Use a fixed table
// and the top 12 bits to find a boundary about every 4 KiB after the minimum.
function commonRanges(scripts: Map<string, Buffer>) {
  const gear = Array.from({ length: 256 }, (_, i) => createHash('sha256').update(Uint8Array.of(i)).digest().readInt32LE());
  const ranges = new Map<string, { start: number; end: number; key: string }[]>();
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const [path, raw] of scripts) {
    const chunks = [];
    let rolling = 0, start = 0;
    for (let end = 1; end <= raw.length; end++) {
      rolling = (rolling << 1) + gear[raw[end - 1]];
      if (end !== raw.length && (end - start < 512 || rolling >>> 20 !== 0)) continue;
      const key = sha256(raw.subarray(start, end));
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
      chunks.push({ start, end, key });
      start = end;
    }
    ranges.set(path, chunks);
  }
  // Adjacent common ranges may share one dictionary when they always occur
  // together. Split at every file edge or change of neighbour in any version.
  // Only merge A and B when all copies of A precede B and all B follow A.
  const next = new Map<string, string>();
  const prev = new Map<string, string>();
  function remember(map: Map<string, string>, key: string, neighbor: string) {
    map.set(key, map.has(key) && map.get(key) !== neighbor ? '' : neighbor);
  }
  for (const chunks of ranges.values()) {
    for (const [i, { key }] of chunks.entries()) {
      if (!repeated.has(key)) continue;
      remember(prev, key, chunks[i - 1]?.key ?? '');
      remember(next, key, chunks[i + 1]?.key ?? '');
    }
  }
  return { ranges, repeated, next, prev };
}

// Z_SYNC_FLUSH ends a nonfinal DEFLATE block on a byte boundary. Empty
// stored blocks align the next base64 string without changing decoded bytes.
const EMPTY = Buffer.from([0, 0, 0, 255, 255]);
function alignedBlock(bytes: Buffer): string {
  const body = deflateRawSync(bytes, { level: 9, finishFlush: constants.Z_SYNC_FLUSH });
  return Buffer.concat([body, ...Array<Buffer>(body.length % 3).fill(EMPTY)]).toString('base64');
}

function shareScripts(files: Record<string, AssetRecord>, scripts: Map<string, Buffer>): SharedScripts {
  const shared: SharedScripts = { blocks: [], copies: [] };
  const ids = new Map<string, number>();
  const { ranges, repeated, next, prev } = commonRanges(scripts);
  for (const [path, raw] of scripts) {
    const parts: number[] = [];
    let offset = 0;
    const append = (end: number) => {
      if (end === offset) return;
      const bytes = raw.subarray(offset, end);
      const key = sha256(bytes);
      if (!ids.has(key)) {
        ids.set(key, shared.blocks.length);
        shared.blocks.push(alignedBlock(bytes));
      }
      parts.push(ids.get(key)!);
      offset = end;
    };
    // Compress adjacent unique bytes together to preserve the local dictionary.
    for (const { start, end, key } of ranges.get(path)!) {
      if (!repeated.has(key)) continue;
      const before = prev.get(key);
      const after = next.get(key);
      if (!before || next.get(before) !== key) append(start);
      if (!after || prev.get(after) !== key) append(end);
    }
    if (!parts.length) continue;
    append(raw.length);
    const gzip = Buffer.from(files[path][2], 'base64');
    const prefix = Buffer.concat([gzip.subarray(0, 10), EMPTY]).toString('base64');
    // An empty final block closes the stream before the original CRC and size.
    const trailer = Buffer.concat([Buffer.from([3, 0]), gzip.subarray(-8)]).toString('base64');
    const data = prefix + parts.map(i => shared.blocks[i]).join('') + trailer;
    assert.deepEqual(gunzipSync(Buffer.from(data, 'base64')), raw);
    files[path][2] = prefix;
    shared.copies.push([path, parts, trailer]);
  }
  return shared;
}

/** Recovers both earlier and shared asset tables without executing the worker. */
export function assetsOf(worker: string): Record<string, AssetRecord> {
  const marker = '\nconst assets = ';
  const at = worker.lastIndexOf(marker);
  assert.ok(at >= 0, 'not a site worker');
  const [table, extra] = worker.slice(at + marker.length).split(SHARED);
  const files = JSON.parse(table.trim().replace(/;$/, '')) as Record<string, AssetRecord>;
  if (extra !== undefined) {
    const shared = JSON.parse(extra.split(';\n', 1)[0]) as SharedScripts | LegacyScripts;
    if (Array.isArray(shared)) {
      for (const [body, copies] of shared) {
        for (const [path, trailer] of copies) files[path][2] += body + trailer;
      }
    } else {
      for (const [path, ids, trailer] of shared.copies) files[path][2] += ids.map(i => shared.blocks[i]).join('') + trailer;
    }
  }
  return files;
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
  const scripts = new Map<string, Buffer>();
  if (o.keep !== undefined) {
    // Retain the original bytes. Older bundles only need one compressed form.
    const previous = assetsOf(o.keep);
    for (const path of Object.keys(previous).sort()) {
      if (!retain(path)) continue;
      const record = previous[path];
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
  // Include current and archived modules in the same deterministic order.
  // Keep Brotli for current browsers and leave non-asset responses untouched.
  if (o.keep !== undefined && o.gzipBudget !== undefined) {
    for (const [path, record] of Object.entries(sorted)) {
      if (!/^\/assets\/[\w.-]+\.(js|css)$/.test(path) || record.length !== 4) continue;
      const data = Buffer.from(record[2], 'base64');
      if (data[3] !== 0) continue;
      const content = gunzipSync(data);
      if (content.length >= 2048) scripts.set(path, content);
    }
  }
  const shared = shareScripts(sorted, scripts);
  // Reassemble once at module initialization. Serving a request is unchanged.
  const restore = shared.copies.length ? SHARED + JSON.stringify(shared) + ';\n' +
    "for (const [path, ids, tail] of sharedScripts.copies) assets[path][2] += ids.map(i => sharedScripts.blocks[i]).join('') + tail;\n" : '\n';
  const render = () => `// Qubitcent public distribution ${o.commit}\n${o.handler}\nconst policy = ${JSON.stringify(policy, null, 2)};\nconst assets = ${JSON.stringify(sorted)};${restore}`;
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
