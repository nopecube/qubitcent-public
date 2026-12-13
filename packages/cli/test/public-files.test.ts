import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the public-file check reads staged bytes and identifies generated key files without printing them', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'qubitcent-public-files-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../../scripts/check-public-files.ts', import.meta.url));
  const check = () => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  execFileSync('git', ['init', '--quiet'], { cwd });

  const material = 'ab'.repeat(32);
  const filename = 'renamed backup.txt';
  await writeFile(join(cwd, filename), JSON.stringify({ secretKeyHex: material }));
  await writeFile(join(cwd, 'priv_validator_key.2.json'), '{}');
  execFileSync('git', ['add', '--', filename, 'priv_validator_key.2.json'], { cwd });
  await writeFile(join(cwd, filename), JSON.stringify({ publicKeyHex: material }));
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /renamed backup\.txt/);
  assert.match(rejected.stderr, /priv_validator_key\.2\.json/);
  assert.ok(!(rejected.stdout + rejected.stderr).includes(material));

  execFileSync('git', ['rm', '--cached', '--', 'priv_validator_key.2.json'], { cwd });
  execFileSync('git', ['add', '--', filename], { cwd });
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);
});
