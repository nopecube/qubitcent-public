// Builds the website twice from the same checkout and requires byte-identical output, so anyone
// can rebuild a release and compare its file hashes with the published manifest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const web = join(import.meta.dirname, '../apps/web');
const vite = join(import.meta.dirname, '../node_modules/vite/bin/vite.js');

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

function build(): { dir: string; hashes: Map<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'qc-web-build-'));
  const r = spawnSync(process.execPath, [vite, 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'error'], { cwd: web, stdio: 'inherit' });
  assert.equal(r.status, 0, 'vite build failed');
  const hashes = new Map(walk(dir).sort().map((f) => [relative(dir, f).split('\\').join('/'), createHash('sha256').update(readFileSync(f)).digest('hex')]));
  return { dir, hashes };
}

const a = build();
const b = build();
try {
  const differ = [...new Set([...a.hashes.keys(), ...b.hashes.keys()])].filter((k) => a.hashes.get(k) !== b.hashes.get(k));
  assert.deepEqual(differ, [], 'two builds from one checkout differ');
  const tree = createHash('sha256').update([...a.hashes].map(([k, v]) => `${v}  ${k}\n`).join('')).digest('hex');
  console.log(`reproducible web build: ${a.hashes.size} files, tree sha256 ${tree}`);
} finally {
  rmSync(a.dir, { recursive: true, force: true });
  rmSync(b.dir, { recursive: true, force: true });
}
