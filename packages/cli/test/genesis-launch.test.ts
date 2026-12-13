import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_PARAMS, QC_SUITE_1, chainIdOf, consKeyOf, consSign, encodePolicy, hex,
  paramsToJson, sha3_384, validatorAddress,
} from '@qubitcent/core';
import type { Genesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { DEFAULT_NODE_CONFIG, FilePrivVal, QubitcentNode } from '@qubitcent/node';
import { getFixture } from '../../core/test/fixtures.ts';
import { LAUNCH_CONTEXT, LAUNCH_SCHEMA, launchMessage } from '../../node/src/trust/genesis-endorsements.ts';
import { GENESIS_ROSTER_COLUMNS } from '../../node/src/trust/genesis-roster.ts';
import { assessLaunchPower, reviewLaunch } from '../../node/src/trust/launch.ts';

const rowsFor = (count: number, votingPower = 1n) => Array.from({ length: count }, (_, i) => ({
  votingPower, consensusAddress: String(i), controlGroup: 'c' + i, failureDomain: 'd' + i,
  publicIdentity: 'op ' + i, operatorLabel: 'op-' + i,
}));
const assess = (rows: ReturnType<typeof rowsFor>, n = rows.length) =>
  assessLaunchPower(rows, new Set(rows.slice(0, n).map(v => v.consensusAddress)));

test('launch uses total power even with missing signers and strictly more than two thirds', () => {
  for (const count of [1, 4, 6]) assert.equal(assess(rowsFor(count)).survivesAnyTwoDeclaredLosses, false);
  const seven = rowsFor(7, 2n ** 54n);
  assert.equal(assess(seven).survivesAnyTwoDeclaredLosses, true);
  assert.equal(assess(seven, 6).survivesAnyTwoDeclaredLosses, false);
  assert.equal(assess(seven, 0).signedPower, '0');
  const many = rowsFor(64);
  assert.equal(assess(many).minimumCommitPower, '43');
  assert.equal(assess(many).minimumBlockingPower, '22');
  assert.equal(assess(many, 45).survivesAnyTwoDeclaredLosses, true);
  assert.equal(assess(many, 44).survivesAnyTwoDeclaredLosses, false);
  many[0]!.votingPower = 32n;
  assert.equal(assess(many).survivesAnyTwoDeclaredLosses, false);
});

test('launch groups shared controllers and infrastructure and counts mixed losses once', () => {
  const rows = rowsFor(10);
  rows[1]!.controlGroup = 'c0';
  rows[1]!.failureDomain = 'd0';
  assert.equal(assess(rows).worstRemainingSignedPower, '7');
  rows[1]!.failureDomain = 'd1';
  rows[3]!.failureDomain = 'd2';
  assert.deepEqual(assess(rows).worstPair, ['control/c0', 'domain/d2']);
  assert.equal(assess(rows).worstRemainingSignedPower, '6');
  assert.equal(assess(rows).survivesAnyTwoDeclaredLosses, false);
  rows[4]!.controlGroup = 'C0';
  assert.throws(() => assess(rows), /canonical lowercase/);
  rows[4]!.controlGroup = 'c4';
  rows[4]!.publicIdentity = ' ＯＰ   0 ';
  assert.throws(() => assess(rows), /one public identity/);
  assert.equal(assess(rowsFor(64).map(v => ({ ...v, controlGroup: 'same' }))).worstRemainingSignedPower, '0');
  assert.equal(assess(rowsFor(64).map(v => ({ ...v, failureDomain: 'same' }))).worstRemainingSignedPower, '0');
});

test('mainnet checks signatures over exact genesis and roster before opening the signer, including restarts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qc-launch-'));
  try {
    const backend = createOpensslBackend();
    const signers = (await getFixture()).lightVals.slice(0, 7);
    assert.equal(signers.length, 7);
    const validators = signers.map((signer, i) => ({
      operatorPolicy: hex(encodePolicy({ suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(i + 1), pkB: new Uint8Array(48).fill(i + 1) })),
      consKey: hex(consKeyOf(signer)), selfBond: '1000000000000',
    }));
    const genesis: Genesis = {
      chainName: 'synthetic-launch-test', networkProfile: 'mainnet', addressHrp: 'qc', genesisTimeMs: 1_800_000_000_000,
      params: paramsToJson(DEFAULT_PARAMS), genesisSupply: '7000000000000', reserve: '0',
      accounts: validators.map(v => ({ policy: v.operatorPolicy, balance: '0' })), validators,
    };
    const file = join(home, 'genesis-launch.json');
    const roster = join(home, 'genesis-operators.csv');
    const chainId = chainIdOf(genesis);
    const addresses = signers.map(s => validatorAddress(consKeyOf(s)));
    const csv = [GENESIS_ROSTER_COLUMNS.join(','), ...validators.map((v, i) =>
      ['op-' + i, 'id-' + i, 'c-' + i, 'd-' + i, v.operatorPolicy, v.consKey, hex(addresses[i]!), 'external-review-id', 'reviewed'].join(','))].join('\n');
    const rosterHash = sha3_384(Buffer.from(csv));
    await writeFile(join(home, 'genesis.json'), JSON.stringify(genesis));
    const start = (validator: boolean) => QubitcentNode.start({
      ...DEFAULT_NODE_CONFIG, home, validator, p2pPort: 0, rpcPort: 0,
    }, { log: () => {} });
    await assert.rejects(start(true), /mainnet signing blocked.*genesis-operators.csv/);
    await (await start(false)).stop();
    assert.ok(!(await readdir(home)).includes('privval'));
    await writeFile(roster, csv.replace('external-review-id', ''));
    await assert.rejects(start(true), /identity_evidence_reference/);
    await writeFile(roster, csv);
    const run = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/genesis-launch.ts'), home, ...args], { encoding: 'utf8' });
    const plan = run('--plan');
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(JSON.parse(plan.stdout).accepted, false);
    const binding = { schema: LAUNCH_SCHEMA, chainId: hex(chainId), rosterHash: hex(rosterHash) };
    assert.deepEqual(JSON.parse(plan.stdout).unsignedTemplate, { ...binding, endorsements: [] });
    await assert.rejects(start(true), /genesis-launch.json/);
    const endorsements = await Promise.all(signers.map(async (key, i) => ({
      consensusAddress: hex(addresses[i]!),
      signature: hex(await consSign(backend, key, launchMessage(chainId, rosterHash, addresses[i]!), LAUNCH_CONTEXT)),
    })));
    const envelope = { ...binding, endorsements };
    await writeFile(file, JSON.stringify({ ...binding, endorsements: endorsements.slice(0, 6) }));
    assert.equal(run().status, 3);
    await assert.rejects(start(true), /insufficient signed power/);
    assert.ok(!(await readdir(home)).includes('privval'));
    await writeFile(file, JSON.stringify(envelope));
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /external-review-id/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.accepted, true);
    assert.equal(report.power.minimumCommitPower, '46667');
    assert.equal(report.power.worstRemainingSignedPower, '50000');
    await assert.rejects(start(true), /no signing key/);
    await FilePrivVal.addKeyFile(join(home, 'privval'), signers[0]!);
    const node = await start(true);
    try {
      assert.equal(node.status().votingPower?.current.minimumCommitKeys, 5);
      assert.equal(node.status().votingPower?.current.minimumBlockingKeys, 3);
      assert.equal(node.halted(), null);
    } finally {
      await node.stop();
    }
    const verify = () => reviewLaunch(home, genesis, backend, 'verify');
    await writeFile(roster, csv + '\r\n');
    await assert.rejects(start(true), /roster hash mismatch/);
    await writeFile(file, JSON.stringify({ ...envelope, rosterHash: hex(sha3_384(Buffer.from(csv + '\r\n'))) }));
    await assert.rejects(verify(), /invalid QC-SUITE-1 signature/);
    await writeFile(roster, csv);
    await writeFile(file, JSON.stringify({ ...envelope, endorsements: [endorsements[0], endorsements[0]] }));
    await assert.rejects(verify(), /duplicate consensus address/);
    await writeFile(file, JSON.stringify(envelope).replace('{"schema"', '{"schema":"duplicate","schema"'));
    await assert.rejects(verify(), /duplicate JSON property/);
    await writeFile(file, JSON.stringify({ ...envelope, schema: 'qubitcent-genesis-endorsements/1' }));
    await assert.rejects(verify(), /expected schema/);
    await writeFile(file, JSON.stringify(envelope));
    await assert.rejects(reviewLaunch(home, { ...genesis, chainName: 'other-network' }, backend, 'verify'), /chainId/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
