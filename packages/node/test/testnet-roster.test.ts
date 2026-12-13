import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PARAMS, QC_SUITE_1, chainIdOf, encodePolicy, fromHex, fullValidatorCertificateBlockBytes, hex, validatorAddress,
  paramsToJson, type Genesis,
} from '@qubitcent/core';
import { assembleTestnetGenesis, inspectTestnetGenesis, reviewTestnetRoster } from '../src/trust/testnet-roster.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

// Public shapes only. There are no signing keys and no network connections in these fixtures.
function candidate(n: number, power = 1n): Genesis {
  const validators = Array.from({ length: n }, (_, i) => ({
    operatorPolicy: hex(encodePolicy({
      suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(i + 1), pkB: new Uint8Array(48).fill(i + 1),
    })),
    consKey: hex(new Uint8Array(2000).fill(i + 101)),
    selfBond: String(power),
  }));
  return {
    chainName: 'synthetic-roster-exercise', networkProfile: 'testnet', addressHrp: 'tqc',
    genesisTimeMs: 1_800_000_000_000, params: paramsToJson({ ...DEFAULT_PARAMS, minSelfBond: 1n, powerReduction: 1n }),
    genesisSupply: String(power * BigInt(n)), reserve: '0',
    accounts: validators.map(v => ({ policy: v.operatorPolicy, balance: '0' })), validators,
  };
}

function allocation(g: Genesis) {
  return {
    ...g, accounts: [],
    validators: g.validators.map(({ operatorPolicy, consKey, selfBond }) => ({
      registration: {
        networkProfile: 'testnet', addressHrp: 'tqc', operatorPolicy, consKey,
        consensusAddress: hex(validatorAddress(fromHex(consKey))),
      },
      balance: '0', selfBond,
    })),
  };
}

test('assembly requires complete public registrations and explicit balanced synthetic allocations', async () => {
  const g = candidate(4);
  const plan = allocation(g);
  const assemble = (p: unknown) => assembleTestnetGenesis(JSON.stringify(p));
  assert.deepEqual(await assemble(plan), g);
  const sample = await readFile(new URL('../../../docs/testnet-operators.template.plan.json', import.meta.url), 'utf8');
  await assert.rejects(assembleTestnetGenesis(sample), /invalid public key/);
  await assert.rejects(assemble({ ...plan, networkProfile: 'mainnet' }), /testnet/);
  await assert.rejects(assemble({ ...plan, reserve: '1' }), /supply mismatch/);
  const changed = structuredClone(plan);
  changed.validators[0]!.balance = '19';
  changed.genesisSupply = '23';
  assert.equal((await assemble(changed)).validators.length, 4);
  const first = plan.validators[0]!;
  const reject = (patch: object, reason: RegExp) => assert.rejects(assemble({
    ...plan, validators: [{ ...first, registration: { ...first.registration, ...patch } }, ...plan.validators.slice(1)],
  }), reason);
  await reject({ networkProfile: 'devnet' }, /testnet/);
  await reject({ private: 'extra' }, /requires exactly/);
  await reject({ consensusAddress: '0'.repeat(40) }, /mismatched consensus address/);
  await reject({ operatorPolicy: 'abcd' }, /invalid public key/);
  await reject({ operatorPolicy: first.registration.operatorPolicy.slice(0, 4) + first.registration.consKey }, /separate/);
  await reject(plan.validators[1]!.registration, /duplicate/);
  await assert.rejects(assemble({ ...plan, validators: [{ registration: first.registration, selfBond: '4' }] }), /requires exactly/);
});

async function roster(g: Genesis) {
  const template = await inspectTestnetGenesis(JSON.stringify(g));
  template.validators.forEach((v, i) => Object.assign(v, {
    publicIdentity: 'org-' + i, controlGroup: 'owner-' + i, failureDomain: 'region-' + i,
    identityEvidenceSha256: digest(template.chainId + i), reviewedBy: 'independent-reviewer',
  }));
  return template;
}

test('off-chain roster pins every operator and consensus address to the initialized testnet', async () => {
  const g = candidate(4);
  const text = JSON.stringify(g);
  const sample = JSON.parse(await readFile(new URL('../../../docs/testnet-operators.template.json', import.meta.url), 'utf8'));
  const prepared = await inspectTestnetGenesis(text);
  assert.deepEqual(Object.keys(prepared.validators[0]!), Object.keys(sample.validators[0]));
  assert.equal(prepared.chainId, hex(chainIdOf(g)));
  await assert.rejects(reviewTestnetRoster(text, JSON.stringify(prepared)), /canonical lowercase/);
  const input = await roster(g);
  input.validators.reverse();
  const bytes = JSON.stringify(input) + '\r\n';
  const report = await reviewTestnetRoster(text, bytes);
  assert.equal(report.mode, 'rehearsal');
  assert.equal(report.result, 'review-required');
  assert.equal(report.minimumCommitPower, '3');
  assert.equal(report.survivesAnySingleDeclaredLoss, true);
  assert.equal(report.survivesAnyTwoDeclaredLosses, false);
  assert.equal(report.launchAuthorized, false);
  assert.equal(report.rosterHash, createHash('sha3-384').update(bytes).digest('hex'));
  assert.notEqual((await reviewTestnetRoster(text, bytes.trim())).rosterHash, report.rosterHash);
  assert.equal((await reviewTestnetRoster(text, bytes, { campaign: true })).result, 'blocked');
  const reset = { ...g, genesisTimeMs: g.genesisTimeMs + 1 };
  await assert.rejects(reviewTestnetRoster(JSON.stringify(reset), bytes), /chain ID mismatch/);
  await assert.rejects(reviewTestnetRoster(text, bytes, { previousChainId: prepared.chainId }), /new chain ID/);
  await assert.rejects(reviewTestnetRoster(text, bytes, { previousChainId: 'bad' }), /96 lowercase/);
  const after = await reviewTestnetRoster(JSON.stringify(reset), JSON.stringify(await roster(reset)), { previousChainId: prepared.chainId });
  assert.equal(after.previousChainId, prepared.chainId);
  assert.notEqual(after.chainId, prepared.chainId);
});

test('single controller or shared infrastructure can block progress with one third, including weighted sets', async () => {
  const g = candidate(5, 1n << 54n);
  g.validators[0]!.selfBond = String(2n << 54n);
  g.genesisSupply = String(6n << 54n);
  const weighted = await reviewTestnetRoster(JSON.stringify(g), JSON.stringify(await roster(g)));
  assert.equal(weighted.result, 'blocked');
  assert.equal(weighted.totalVotingPower, String(6n << 54n));
  assert.equal(weighted.minimumCommitPower, String((4n << 54n) + 1n));
  assert.equal(weighted.singleLosses.filter(v => !v.sufficient).length, 2);
  const equal = candidate(6);
  for (const label of ['controlGroup', 'failureDomain'] as const) {
    const list = await roster(equal);
    list.validators[1]![label] = list.validators[0]![label];
    const report = await reviewTestnetRoster(JSON.stringify(equal), JSON.stringify(list));
    assert.equal(report.survivesAnySingleDeclaredLoss, false);
    assert.equal(report.result, 'blocked');
    assert.equal(report.singleLosses.find(v => !v.sufficient)!.remainingPower, '4');
  }
});

test('64-key campaign requires 43 votes and a single-loss margin, separate from two-loss diagnostics', async () => {
  const g = candidate(64);
  const list = await roster(g);
  const review = () => reviewTestnetRoster(JSON.stringify(g), JSON.stringify(list), { campaign: true });
  const initial = await review();
  assert.equal(initial.mode, 'campaign');
  assert.equal(initial.result, 'review-required');
  assert.equal(initial.minimumCommitPower, '43');
  assert.equal(initial.minimumBlockingPower, '22');
  assert.equal(initial.survivesAnyTwoDeclaredLosses, true);
  list.validators.slice(0, 21).forEach(v => { v.failureDomain = 'common'; });
  const marginal = await review();
  assert.equal(marginal.survivesAnySingleDeclaredLoss, true);
  assert.equal(marginal.survivesAnyTwoDeclaredLosses, false);
  assert.equal(marginal.worstRemainingPower, '42');
  list.validators[21]!.failureDomain = 'common';
  assert.equal((await review()).result, 'blocked');
  list.validators.forEach((v, i) => { v.failureDomain = i < 32 ? 'host-a' : 'host-b'; });
  assert.equal((await review()).result, 'blocked');
});

test('operator declarations cannot override power, duplicate evidence across identities or split one owner', async () => {
  const g = candidate(4);
  const list = await roster(g);
  const text = JSON.stringify(g);
  const [a, b] = list.validators;
  const reject = async (patch: object, reason: RegExp) => {
    const copy = structuredClone(list);
    Object.assign(copy.validators[1]!, patch);
    await assert.rejects(reviewTestnetRoster(text, JSON.stringify(copy)), reason);
  };
  await reject({ votingPower: '2' }, /power differs/);
  await reject({ operator: a!.operator }, /operator or voting/);
  await reject({ consensusAddress: a!.consensusAddress }, /duplicate consensus/);
  await reject({ consensusAddress: '0'.repeat(40) }, /unregistered/);
  await reject({ privateMaterial: 'unexpected' }, /requires exactly/);
  await reject({ reviewedBy: b!.publicIdentity }, /separate reviewer/);
  await reject({ identityEvidenceSha256: '0'.repeat(64) }, /SHA-256/);
  await reject({ identityEvidenceSha256: a!.identityEvidenceSha256 }, /consistent evidence/);
  await reject({ publicIdentity: a!.publicIdentity }, /consistent evidence/);
  await reject({ publicIdentity: a!.publicIdentity, identityEvidenceSha256: a!.identityEvidenceSha256 }, /single control group/);
  await reject({ controlGroup: 'MixedCase' }, /canonical/);
  await assert.rejects(reviewTestnetRoster(text, JSON.stringify(list).replace('{"schema"', '{"schema":"alias","schema"')), /duplicate JSON/);
  list.validators.pop();
  await assert.rejects(reviewTestnetRoster(text, JSON.stringify(list)), /one roster entry/);
});

test('genesis preflight refuses other profiles, hidden fields, bad supply, truncation and uncertifiable blocks', async () => {
  const g = candidate(4);
  const reject = (patch: object, reason: RegExp) =>
    assert.rejects(inspectTestnetGenesis(JSON.stringify({ ...g, ...patch })), reason);
  await reject({ networkProfile: 'devnet' }, /testnet\/tqc/);
  await reject({ networkProfile: 'mainnet', addressHrp: 'qc' }, /testnet\/tqc/);
  await reject({ addressHrp: 'qc' }, /testnet\/tqc/);
  await reject({ chainName: '  ' }, /nonempty/);
  await reject({ genesisSupply: '5' }, /supply mismatch/);
  await reject({ note: 'extra' }, /requires exactly/);
  await reject({ accounts: [{ ...g.accounts[0], extra: 'unexpected' }] }, /account requires exactly/);
  await reject({ validators: [{ ...g.validators[0], extra: 'unexpected' }] }, /validator requires exactly/);
  const reused = structuredClone(g.validators);
  reused[0]!.consKey = g.accounts[1]!.policy.slice(4);
  await reject({ validators: reused }, /separate/);
  await reject({ params: { ...g.params, maxValidators: 3 } }, /exceeds maxValidators/);
  const required = fullValidatorCertificateBlockBytes(g.params.maxValidators);
  await reject({ params: { ...g.params, maxBlockBytes: required - 1 } }, /full validator certificate/);
  await inspectTestnetGenesis(JSON.stringify({ ...g, params: { ...g.params, maxBlockBytes: required } }));
});

test('roster CLI distinguishes usage, malformed input, blocked campaign and review, without opening a node home', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-testnet-review-'));
  try {
    const g = candidate(4);
    const genesis = join(dir, 'genesis.json');
    const operators = join(dir, 'testnet-operators.json');
    await writeFile(genesis, JSON.stringify(g));
    await writeFile(operators, JSON.stringify(await roster(g)));
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/testnet-roster.ts', ...args], { encoding: 'utf8' });
    assert.equal(run().status, 2);
    assert.equal(run('--help').status, 0);
    assert.equal(run(genesis, '--inspect', '--campaign').status, 2);
    assert.equal(run(genesis, operators, '--campaign', '--campaign').status, 2);
    assert.equal(run(genesis, operators, '--previous-chain-id').status, 2);
    await writeFile(genesis, JSON.stringify(allocation(g)));
    const assembled = run(genesis, '--assemble');
    assert.equal(assembled.status, 0, assembled.stderr);
    assert.deepEqual(JSON.parse(assembled.stdout), g);
    await writeFile(genesis, assembled.stdout);
    const template = run(genesis, '--inspect');
    assert.equal(template.status, 0, template.stderr);
    assert.equal(JSON.parse(template.stdout).validators[0].reviewedBy, '');
    const report = run(genesis, operators);
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(report.stdout).launchAuthorized, false);
    assert.equal(run(genesis, operators, '--campaign').status, 3);
    await writeFile(operators, Buffer.of(0xff));
    assert.equal(run(genesis, operators).status, 1);
    assert.deepEqual((await readdir(dir)).sort(), ['genesis.json', 'testnet-operators.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
