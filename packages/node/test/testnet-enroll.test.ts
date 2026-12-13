import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  checkGenesisValidatorAllocations, DEFAULT_PARAMS, fromHex, hex, paramsToJson,
  parseGenesis, registryForProfile, validatorAddress,
} from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { FilePrivVal, nodePaths } from '../src/index.ts';

const cli = join(import.meta.dirname, '../../../scripts/testnet-enroll.ts');

async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'qubitcent-enrollment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'new test operator');
}

function run(status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, status);
  const log = result.stdout + result.stderr;
  assert.ok(!/[0-9a-f]{40}|secretKey|skA|skB|new test operator/i.test(log), 'console must omit keys and local paths');
  return log;
}

test('offline registration matches two separate local signers and a real testnet genesis allocation', async t => {
  const home = await folder(t);
  assert.match(run(0, home), /Share only registration.json/);
  assert.deepEqual((await readdir(home)).sort(), ['.gitignore', 'operator', 'privval', 'registration.json']);
  assert.equal(await readFile(join(home, '.gitignore'), 'utf8'), '*\n');
  const registration = join(home, 'registration.json');
  const record = JSON.parse(await readFile(registration, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['addressHrp', 'consKey', 'consensusAddress', 'networkProfile', 'operatorPolicy']);
  assert.equal(record.networkProfile, 'testnet');
  assert.equal(record.addressHrp, 'tqc');
  assert.match(record.operatorPolicy, /^0001[0-9a-f]{4000}$/);
  assert.match(record.consKey, /^[0-9a-f]{4000}$/);
  assert.notEqual(record.operatorPolicy.slice(4), record.consKey);
  assert.equal(hex(validatorAddress(fromHex(record.consKey))), record.consensusAddress);

  const privatePaths = [home, registration];
  const backend = createOpensslBackend();
  for (const [dir, expected] of [[join(home, 'operator'), record.operatorPolicy.slice(4)], [nodePaths(home).privval, record.consKey]]) {
    const signer = await FilePrivVal.open(dir, backend);
    try {
      assert.equal(signer.lastSignedHeight(), null);
      assert.deepEqual(signer.consKeys().map(k => hex(k)), [expected]);
    } finally { await signer.close(); }
    privatePaths.push(dir, join(dir, 'priv_validator_key.json'), join(dir, 'privval_state.json'));
  }
  if (process.platform !== 'win32') {
    for (const p of privatePaths) assert.equal((await stat(p)).mode & 0o077, 0);
  }
  const selfBond = String(DEFAULT_PARAMS.minSelfBond);
  const genesis = parseGenesis(JSON.stringify({
    chainName: 'registration-fixture', networkProfile: record.networkProfile, addressHrp: record.addressHrp,
    genesisTimeMs: 1, genesisSupply: selfBond, reserve: '0', params: paramsToJson(DEFAULT_PARAMS),
    accounts: [{ policy: record.operatorPolicy, balance: '0' }],
    validators: [{ operatorPolicy: record.operatorPolicy, consKey: record.consKey, selfBond }],
  }));
  const [entry] = checkGenesisValidatorAllocations(genesis, registryForProfile('testnet'));
  assert.equal(entry.consensusAddress, record.consensusAddress);
  assert.ok(entry.votingPower > 0n);
  run(1, home);
  assert.deepEqual(JSON.parse(await readFile(registration, 'utf8')), record);
});

test('enrollment rejects existing homes, missing parents and unsolicited parameters without writing', async t => {
  const home = await folder(t);
  run(2, home, '--mainnet');
  run(1, join(home, 'child'));
  await mkdir(home);
  run(1, home);
  assert.deepEqual(await readdir(home), []);
  await writeFile(join(home, 'registration.json'), 'reserved');
  run(1, home);
  assert.equal(await readFile(join(home, 'registration.json'), 'utf8'), 'reserved');
  assert.deepEqual(await readdir(home), ['registration.json']);
});
