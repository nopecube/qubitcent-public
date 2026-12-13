import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PARAMS, QC_SUITE_1, encodePolicy, hex, paramsToJson, validatorAddress } from '@qubitcent/core';
import type { Policy } from '@qubitcent/core';

const publicPolicy = (seed: number): Policy => ({ suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(seed), pkB: new Uint8Array(48).fill(seed) });

test('genesis review CLI checks a supplied mainnet candidate without writing keys or changing its input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qubitcent-genesis-review-'));
  try {
    const genesisPath = join(dir, 'genesis.json');
    const source = {
      chainName: 'qubitcent-mainnet-golden',
      networkProfile: 'mainnet',
      addressHrp: 'qc',
      genesisTimeMs: 1_800_000_000_000,
      params: paramsToJson(DEFAULT_PARAMS),
      genesisSupply: '2000000000000',
      reserve: '0',
      accounts: [1, 2].map((seed) => ({ policy: hex(encodePolicy(publicPolicy(seed))), balance: '0' })),
      validators: [1, 2].map((seed) => ({
        operatorPolicy: hex(encodePolicy(publicPolicy(seed))),
        consKey: seed.toString(16).padStart(2, '0').repeat(2000),
        selfBond: '1000000000000',
      })),
    };
    const original = `${JSON.stringify(source, null, 2)}\n`;
    await writeFile(genesisPath, original, { flag: 'wx' });
    const run = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout) as {
      result: string;
      chainId: string;
      validatorCount: number;
      initializedValidatorCount: number;
      quorum: { totalVotingPower: string; minimumCommitPower: string; minimumCommitKeys: number; minimumBlockingPower: string; minimumBlockingKeys: number };
      validators: { votingPower: string; shareBps: string }[];
    };
    assert.equal(report.result, 'candidate-valid-review-required');
    assert.equal(report.chainId, 'b37f72bbf2e2232840764dc542ea33b372332ec25184cbebae6c618378286da4159e14ce7482a8a5dfb90a7e3182dc06');
    assert.equal(report.validatorCount, 2);
    assert.equal(report.initializedValidatorCount, 2);
    assert.deepEqual(report.validators.map((v) => [v.votingPower, v.shareBps]), [['10000', '5000'], ['10000', '5000']]);
    assert.deepEqual(report.quorum, {
      totalVotingPower: '20000', minimumCommitPower: '13334', minimumCommitKeys: 2,
      minimumBlockingPower: '6667', minimumBlockingKeys: 1,
    });
    assert.equal(await readFile(genesisPath, 'utf8'), original);

    const rosterPath = join(dir, 'operators.csv');
    const csv = [
      'operator_label,public_identity,control_group,failure_domain,operator_policy_hex,consensus_public_key_hex,consensus_address_hex,identity_evidence_reference,review_status',
      ...source.validators.map((validator, index) => {
        const address = hex(validatorAddress(Uint8Array.from(validator.consKey.match(/../g)!.map((byte) => Number.parseInt(byte, 16)))));
        return [`operator-${index + 1}`, `identity-${index + 1}`, 'group-a', `site-${index + 1}`, validator.operatorPolicy, validator.consKey, address, 'pending-evidence', 'unreviewed'].join(',');
      }),
      '',
    ].join('\n');
    await writeFile(rosterPath, csv, { flag: 'wx' });
    const withRoster = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--roster', rosterPath], { encoding: 'utf8' });
    assert.equal(withRoster.status, 0, withRoster.stderr);
    const rosterReport = JSON.parse(withRoster.stdout) as { operatorRoster: { controlGroups: { name: string; votingPower: string }[] } };
    assert.deepEqual(rosterReport.operatorRoster.controlGroups.map(({ name, votingPower }) => [name, votingPower]), [['group-a', '20000']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('genesis review CLI refuses the intentionally incomplete template', () => {
  const run = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), resolve('docs/genesis-mainnet.template.json')], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /genesis\.genesisTimeMs/);
});
