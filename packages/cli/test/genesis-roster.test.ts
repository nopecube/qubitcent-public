import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PARAMS, QC_SUITE_1, encodePolicy, hex, paramsToJson, validatorAddress } from '@qubitcent/core';
import type { Genesis, Policy } from '@qubitcent/core';
import { reviewGenesisOperatorRoster } from '../../../scripts/genesis-roster.ts';

const policy = (seed: number): Policy => ({ suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(seed), pkB: new Uint8Array(48).fill(seed) });
const sourceRows = [1, 2].map((seed) => ({
  policy: hex(encodePolicy(policy(seed))),
  key: seed.toString(16).padStart(2, '0').repeat(2000),
  address: hex(validatorAddress(Uint8Array.from({ length: 2000 }, () => seed))),
}));
const candidate: Genesis = {
  chainName: 'roster-check', networkProfile: 'mainnet', addressHrp: 'qc', genesisTimeMs: 1_800_000_000_000,
  params: paramsToJson(DEFAULT_PARAMS), genesisSupply: '2000000000000', reserve: '0',
  accounts: sourceRows.map((row) => ({ policy: row.policy, balance: '0' })),
  validators: sourceRows.map((row) => ({ operatorPolicy: row.policy, consKey: row.key, selfBond: '1000000000000' })),
};
const header = 'operator_label,public_identity,control_group,failure_domain,operator_policy_hex,consensus_public_key_hex,consensus_address_hex,identity_evidence_reference,review_status';
const row = (index: number, control = 'group-a', domain = 'site-a'): string => {
  const source = sourceRows[index]!;
  return [`operator-${index + 1}`, `identity-${index + 1}`, control, domain, source.policy, source.key, source.address, `evidence-${index + 1}`, 'reviewed'].join(',');
};
const validCsv = `${header}\r\n${row(0)}\r\n${row(1, 'group-b', 'site-b')}\r\n`;

test('operator roster maps every candidate validator and aggregates actual power by declared labels', () => {
  const report = reviewGenesisOperatorRoster(candidate, validCsv);
  assert.equal(report.validators.length, 2);
  assert.deepEqual(report.controlGroups.map(({ name, validatorKeys, votingPower, shareBps }) => [name, validatorKeys, votingPower, shareBps]), [
    ['group-a', 1, 10_000n, 5_000n], ['group-b', 1, 10_000n, 5_000n],
  ]);
  assert.deepEqual(report.failureDomains.map(({ name, votingPower }) => [name, votingPower]), [['site-a', 10_000n], ['site-b', 10_000n]]);
  assert.match(report.note, /operator-declared/);
});

test('operator roster rejects duplicate, missing, unregistered, and mismatched validator rows', () => {
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${row(0)}\n${row(0)}\n`), /duplicate validator address/);
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${row(0)}\n`), /missing validator addresses/);
  const unregistered = row(0).replace(sourceRows[0]!.address, 'ff'.repeat(20));
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${unregistered}\n${row(1)}\n`), /unregistered validator address/);
  const wrongKeyValues = row(0).split(',');
  wrongKeyValues[5] = sourceRows[1]!.key;
  const wrongKey = wrongKeyValues.join(',');
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${wrongKey}\n${row(1)}\n`), /consensus key does not match/);
});

test('operator roster requires the exact template header and one row per candidate validator', () => {
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `operator_label,consensus_address_hex\n${row(0)}\n`), /expected exact header/);
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${row(0)},extra\n${row(1)}\n`), /expected 9 columns/);
  assert.throws(() => reviewGenesisOperatorRoster(candidate, `${header}\n${row(0).replace('operator-1', '"operator-1"tail')}\n${row(1)}\n`), /unexpected text after closing quote/);
});
