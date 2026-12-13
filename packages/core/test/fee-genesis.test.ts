import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_384 } from '@noble/hashes/sha3.js';
import { hex, U128_MAX, U64_MAX } from '../src/bytes.ts';
import { DecodeError } from '../src/errors.ts';
import { QC_SUITE_1, QC_SUITE_T2, registryForProfile } from '../src/crypto/suites.ts';
import { accountIdOf, encodePolicy } from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';
import { DEFAULT_PARAMS, paramsFromJson, paramsToJson } from '../src/params.ts';
import { txFee, txWeight, writtenAccountsOf } from '../src/fee.ts';
import type { WeightInput } from '../src/fee.ts';
import { canonicalJson, chainIdOf, checkGenesisMaturityHorizon, checkGenesisSupply, checkGenesisValidatorAllocations, fullValidatorCertificateBlockBytes, genesisAccountIds, genesisValidatorQuorum, genesisValidators, parseGenesis } from '../src/genesis.ts';
import type { Genesis } from '../src/genesis.ts';

const filled = (n: number, v: number): Uint8Array => new Uint8Array(n).fill(v);
const alice = filled(48, 1);
const bob = filled(48, 2);
const transferTo = (recipient: Uint8Array) => ({ type: 'TRANSFER' as const, recipient, amount: 5n });

test('transfer to existing account weighs 507920', () => {
  const w: WeightInput = { bytes: 19792, suite: QC_SUITE_1, body: transferTo(bob), sender: alice, recipientIsNew: false };
  assert.equal(writtenAccountsOf(w.body, w.sender), 2);
  assert.equal(txWeight(DEFAULT_PARAMS, w), 507920n);
  assert.equal(txFee(DEFAULT_PARAMS, w), 507920n);
});

test('transfer to new account weighs 1007920', () => {
  const w: WeightInput = { bytes: 19792, suite: QC_SUITE_1, body: transferTo(bob), sender: alice, recipientIsNew: true };
  assert.equal(txWeight(DEFAULT_PARAMS, w), 1007920n);
});

test('self-transfer writes one account and weighs 457920', () => {
  const w: WeightInput = { bytes: 19792, suite: QC_SUITE_1, body: transferTo(alice), sender: alice, recipientIsNew: false };
  assert.equal(writtenAccountsOf(w.body, w.sender), 1);
  assert.equal(txWeight(DEFAULT_PARAMS, w), 457920n);
});

test('verify weight counts the witness suite once', () => {
  const w: WeightInput = { bytes: 21110, suite: QC_SUITE_T2, body: transferTo(bob), sender: alice, recipientIsNew: false };
  assert.equal(txWeight(DEFAULT_PARAMS, w), 541100n);
});

test('non-transfer types write one account; fee scales with basePrice', () => {
  for (const body of [
    { type: 'VALIDATOR_BOND' as const, amount: 1n },
    { type: 'UNKNOWN' as const, raw: new Uint8Array(3) },
  ]) {
    assert.equal(writtenAccountsOf(body, alice), 1);
  }
  const w: WeightInput = { bytes: 100, suite: QC_SUITE_1, body: { type: 'VALIDATOR_UNBOND', amount: 1n }, sender: alice, recipientIsNew: false };
  assert.equal(txWeight(DEFAULT_PARAMS, w), 10000n + 1000n + 200000n + 50000n);
  assert.equal(txFee({ ...DEFAULT_PARAMS, basePrice: 3n }, w), 3n * 261000n);
});

test('mempool limits are not chain params', () => {
  const json = paramsToJson(DEFAULT_PARAMS);
  for (const k of [...Object.keys(DEFAULT_PARAMS), ...Object.keys(json)]) assert.doesNotMatch(k, /mempool/i);
  assert.equal(Object.keys(json).length, Object.keys(DEFAULT_PARAMS).length);
});

test('default params carry the specified values', () => {
  assert.equal(DEFAULT_PARAMS.minSelfBond, 1_000_000_000_000n);
  assert.equal(DEFAULT_PARAMS.unbondingMs, 1_814_400_000n);
  assert.equal(DEFAULT_PARAMS.evidenceMaxAgeMs, 1_814_400_000n);
  assert.equal(DEFAULT_PARAMS.trustPeriodMs, 1_209_600_000n);
  assert.equal(DEFAULT_PARAMS.downtimeJailMs, 600_000n);
  assert.equal(DEFAULT_PARAMS.powerReduction, 100_000_000n);
  assert.equal(DEFAULT_PARAMS.maxBlockBytes, 4194304);
});

test('params json round-trips and is strict', () => {
  const json = paramsToJson(DEFAULT_PARAMS);
  assert.equal(json.minSelfBond, '1000000000000');
  assert.equal(json.maxValidators, 100);
  assert.deepEqual(paramsFromJson(json), DEFAULT_PARAMS);
  const bad = (m: (j: Record<string, unknown>) => void): void => {
    const j: Record<string, unknown> = { ...json };
    m(j);
    assert.throws(() => paramsFromJson(j as never), TypeError);
  };
  bad((j) => delete j.wBase);
  bad((j) => (j.mempoolMaxTxs = 5));
  bad((j) => (j.wBase = '01'));
  bad((j) => (j.wBase = '-1'));
  bad((j) => (j.wBase = 10));
  bad((j) => (j.maxValidators = '100'));
  bad((j) => (j.maxValidators = -1));
  bad((j) => (j.maxValidators = 1.5));
  assert.throws(() => paramsFromJson(null as never), TypeError);
});

test('genesis parameters require representable fees, limits and time windows', () => {
  const defaults = paramsToJson(DEFAULT_PARAMS);
  assert.throws(() => paramsFromJson({ ...defaults, powerReduction: '0' }), /powerReduction/);
  assert.throws(() => paramsFromJson({ ...defaults, minSelfBond: (U128_MAX + 1n).toString() }), /minSelfBond/);
  assert.throws(() => paramsFromJson({ ...defaults, maxBlockBytes: 0 }), /maxBlockBytes/);
  assert.throws(() => paramsFromJson({ ...defaults, maxValidators: 0 }), /maxValidators/);
  assert.throws(() => paramsFromJson({ ...defaults, downtimeWindow: 0x10000 }), /downtimeWindow/);
  assert.throws(() => paramsFromJson({ ...defaults, downtimeMinSignedBps: 10_001 }), /downtimeMinSignedBps/);
  assert.throws(() => paramsFromJson({ ...defaults, slashDoubleSignBps: '10001' }), /slashDoubleSignBps/);
  assert.throws(() => paramsFromJson({ ...defaults, evidenceMaxAgeMs: (DEFAULT_PARAMS.unbondingMs + 1n).toString() }), /evidenceMaxAgeMs/);
  assert.throws(() => paramsFromJson({ ...defaults, trustPeriodMs: defaults.unbondingMs }), /trustPeriodMs/);
  assert.throws(() => paramsFromJson({ ...defaults, downtimeJailMs: (U64_MAX + 1n).toString() }), /downtimeJailMs/);
  assert.throws(() => paramsFromJson({ ...defaults, wBase: U64_MAX.toString() }), /maximum transaction weight/);
  assert.throws(() => paramsFromJson({ ...defaults, basePrice: U128_MAX.toString() }), /maximum transaction fee/);
  assert.equal(paramsFromJson({ ...defaults, downtimeWindow: 0xffff, downtimeMinSignedBps: 10_000 }).downtimeWindow, 0xffff);
});

test('canonical json sorts keys and has no spaces', () =>
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}'));

test('canonical json rejects floats and unsupported values', () => {
  for (const v of [1.5, NaN, Infinity, 2 ** 53, 1n, undefined, () => 1, Symbol('s'), { a: undefined }]) {
    assert.throws(() => canonicalJson(v), TypeError);
  }
  assert.equal(canonicalJson({ z: { y: 'é"\n', x: [] } }), '{"z":{"x":[],"y":"é\\"\\n"}}');
});

const p0 = (v: number): Policy => ({ suiteId: QC_SUITE_1.id, pkA: filled(1952, v), pkB: filled(48, v) });
const polHex = (v: number): string => hex(encodePolicy(p0(v)));

const baseGenesis = (): Genesis => ({
  chainName: 'qubitcent-devnet-1',
  networkProfile: 'devnet',
  addressHrp: 'tqc',
  genesisTimeMs: 1_800_000_000_000,
  params: paramsToJson(DEFAULT_PARAMS),
  genesisSupply: '1000',
  reserve: '100',
  accounts: [
    { policy: polHex(1), balance: '600' },
    { policy: polHex(2), balance: '200' },
  ],
  validators: [{ operatorPolicy: polHex(1), consKey: '07'.repeat(2000), selfBond: '100' }],
});

test('genesis parsing preserves the canonical digest and requires supported fields', () => {
  const g = { ...baseGenesis(), chainName: '“{}”: test 🔬' };
  const text = JSON.stringify(g, null, 2);
  assert.deepEqual(parseGenesis(text), g);
  assert.deepEqual(chainIdOf(parseGenesis(text)), chainIdOf(g));
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, addressHrp: 'other' })), /addressHrp/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, networkProfile: 'mainnet', addressHrp: 'tqc' })), /mainnet requires qc/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, genesisTimeMs: -1 })), /genesisTimeMs/);
});

test('mainnet is explicit, uses qc and permits only the QC-SUITE-1 profile registry', () => {
  const g = { ...baseGenesis(), networkProfile: 'mainnet' as const, addressHrp: 'qc' as const };
  assert.deepEqual(parseGenesis(JSON.stringify(g)), g);
  assert.notDeepEqual(chainIdOf(g), chainIdOf(baseGenesis()));
  assert.equal(registryForProfile('mainnet').get(QC_SUITE_1.id), QC_SUITE_1);
  assert.equal(registryForProfile('mainnet').get(QC_SUITE_T2.id), undefined);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, chainName: '  ' })), /non-empty name/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, privateKey: 'secret' })), /unknown field privateKey/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, accounts: [{ ...g.accounts[0], mnemonic: 'secret' }] })), /unknown field mnemonic/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...g, validators: [{ ...g.validators[0], peerCertificate: 'cert' }] })), /unknown field peerCertificate/);
});

test('genesis parsing rejects duplicate names within the same JSON object', () => {
  const text = JSON.stringify(baseGenesis());
  assert.throws(() => parseGenesis(text.replace('"reserve":"100"', '"reserve":"100","reserve":"100"')), /duplicate JSON property "reserve"/);
  assert.throws(
    () => parseGenesis(text.replace('"wBase":"10000"', '"wBase":"10000","\\u0077Base":"10000"')),
    /duplicate JSON property "wBase"/,
  );
});

test('genesis hashing rejects unpaired Unicode in names and values', () => {
  const unpaired = String.fromCharCode(0xd800);
  const g = { ...baseGenesis(), chainName: unpaired };
  assert.throws(() => chainIdOf(g), /unpaired Unicode surrogate/);
  assert.throws(() => parseGenesis(JSON.stringify(g)), /unpaired Unicode surrogate/);
  assert.throws(() => parseGenesis(JSON.stringify({ ...baseGenesis(), [unpaired]: true })), /unpaired Unicode surrogate/);
});

test('chain id is sha3_384 of canonical json and changes when any genesis field changes', () => {
  const g = baseGenesis();
  const id = chainIdOf(g);
  assert.equal(id.length, 48);
  assert.deepEqual(id, sha3_384(new TextEncoder().encode(canonicalJson(g))));
  assert.deepEqual(chainIdOf(baseGenesis()), id);
  const variants: Genesis[] = [];
  const mut = (f: (x: Genesis) => void): void => {
    const x = baseGenesis();
    f(x);
    variants.push(x);
  };
  mut((x) => (x.chainName = 'other'));
  mut((x) => (x.networkProfile = 'testnet'));
  mut((x) => (x.addressHrp = 'qc'));
  mut((x) => (x.genesisTimeMs += 1));
  mut((x) => (x.params = { ...x.params, wBase: '10001' }));
  mut((x) => (x.genesisSupply = '1001'));
  mut((x) => (x.reserve = '101'));
  mut((x) => (x.accounts[0]!.balance = '601'));
  mut((x) => (x.accounts[0]!.policy = polHex(3)));
  mut((x) => x.accounts.pop());
  mut((x) => (x.validators[0]!.selfBond = '101'));
  mut((x) => (x.validators[0]!.consKey = '08'.repeat(2000)));
  mut((x) => (x.validators[0]!.operatorPolicy = polHex(3)));
  const ids = new Set([hex(id), ...variants.map((v) => hex(chainIdOf(v)))]);
  assert.equal(ids.size, variants.length + 1);
});

test('checkGenesisSupply accepts a balanced genesis', () => {
  assert.doesNotThrow(() => checkGenesisSupply(baseGenesis()));
});

test('genesis balances, bonds and reserve reconcile to the last unit of u128', () => {
  const g = baseGenesis();
  g.genesisSupply = U128_MAX.toString();
  g.reserve = (U128_MAX - 900n).toString();
  assert.doesNotThrow(() => checkGenesisSupply(g));
  for (const delta of [-1n, 1n]) {
    const reserve = (BigInt(g.reserve) + delta).toString();
    assert.throws(() => checkGenesisSupply({ ...g, reserve }), /genesis supply mismatch/);
  }
});

test('checkGenesisSupply rejects balances + bonds + reserve that differ from the supply', () => {
  const g = baseGenesis();
  g.genesisSupply = '1001';
  assert.throws(() => checkGenesisSupply(g), RangeError);
  const h = baseGenesis();
  h.reserve = '99';
  assert.throws(() => checkGenesisSupply(h), RangeError);
  const k = baseGenesis();
  k.validators[0]!.selfBond = '101';
  assert.throws(() => checkGenesisSupply(k), RangeError);
});

test('genesis account ids and validators derive from the chain id', () => {
  const g = baseGenesis();
  const reg = registryForProfile('devnet');
  const chainId = chainIdOf(g);
  const accts = genesisAccountIds(g, reg);
  assert.equal(accts.length, 2);
  assert.deepEqual(accts[0]!.accountId, accountIdOf(chainId, p0(1)));
  assert.equal(accts[0]!.balance, 600n);
  assert.equal(accts[1]!.balance, 200n);
  const vals = genesisValidators(g, reg);
  assert.deepEqual(vals[0]!.operator, accountIdOf(chainId, p0(1)));
  assert.equal(vals[0]!.consKey.length, 2000);
  assert.equal(vals[0]!.selfBond, 100n);
});

test('genesis helpers reject malformed policies and consensus keys', () => {
  const reg = registryForProfile('devnet');
  const trailing = baseGenesis();
  trailing.accounts[0]!.policy += '00';
  assert.throws(() => genesisAccountIds(trailing, reg), DecodeError);
  const short = baseGenesis();
  short.accounts[0]!.policy = polHex(1).slice(0, 100);
  assert.throws(() => genesisAccountIds(short, reg), DecodeError);
  const badKey = baseGenesis();
  badKey.validators[0]!.consKey = '07'.repeat(1999);
  assert.throws(() => genesisValidators(badKey, reg), RangeError);
  const badOp = baseGenesis();
  badOp.validators[0]!.operatorPolicy += '00';
  assert.throws(() => genesisValidators(badOp, reg), DecodeError);
});

const allocationGenesis = (): Genesis => {
  const g = baseGenesis();
  g.networkProfile = 'mainnet';
  g.addressHrp = 'qc';
  g.genesisSupply = '4000000000000';
  g.reserve = '0';
  g.accounts = [
    { policy: polHex(1), balance: '0' },
    { policy: polHex(2), balance: '0' },
  ];
  g.validators = [
    { operatorPolicy: polHex(1), consKey: '07'.repeat(2000), selfBond: '3000000000000' },
    { operatorPolicy: polHex(2), consKey: '08'.repeat(2000), selfBond: '1000000000000' },
  ];
  return g;
};

test('validator allocation review reports deterministic protocol voting powers and exact basis-point shares', () => {
  const allocations = checkGenesisValidatorAllocations(allocationGenesis(), registryForProfile('mainnet'));
  assert.deepEqual(allocations.map(({ votingPower, shareBps }) => [votingPower, shareBps]), [[30_000n, 7_500n], [10_000n, 2_500n]]);
  assert.equal(allocations[0]!.consensusAddress.length, 40);
});

test('mainnet certificate budget matches the QCE-1 encoded empty block with every supported validator signing', () => {
  assert.equal(fullValidatorCertificateBlockBytes(100), 1_956_613);
  assert.throws(() => fullValidatorCertificateBlockBytes(101), /validatorCount/);
  const tooSmall = allocationGenesis();
  tooSmall.params = { ...tooSmall.params, maxBlockBytes: fullValidatorCertificateBlockBytes(100) - 1 };
  assert.throws(() => checkGenesisValidatorAllocations(tooSmall, registryForProfile('mainnet')), /full validator certificate block/);
  const tooManyMax = allocationGenesis();
  tooManyMax.params = { ...tooManyMax.params, maxValidators: 101 };
  assert.throws(() => checkGenesisValidatorAllocations(tooManyMax, registryForProfile('mainnet')), /at most 100/);
});

test('quorum review derives strict commit and blocking thresholds and minimum operator counts', () => {
  const [large, small] = checkGenesisValidatorAllocations(allocationGenesis(), registryForProfile('mainnet'));
  const quorum = genesisValidatorQuorum([
    { ...large!, votingPower: 6n },
    { ...small!, votingPower: 2n, consensusAddress: '10'.repeat(20) },
    { ...small!, votingPower: 2n, consensusAddress: '20'.repeat(20) },
  ]);
  assert.deepEqual(quorum, {
    totalVotingPower: 10n,
    minimumCommitPower: 7n,
    minimumBlockingPower: 4n,
    minimumCommitKeys: 2,
    minimumBlockingKeys: 1,
  });
});

test('validator allocation review rejects unsupported suites, missing operators, duplicate keys, and zero power', () => {
  const unsupported = allocationGenesis();
  unsupported.accounts[0]!.policy = `f002${polHex(1).slice(4)}`;
  unsupported.validators[0]!.operatorPolicy = unsupported.accounts[0]!.policy;
  assert.throws(() => checkGenesisValidatorAllocations(unsupported, registryForProfile('mainnet')));

  const missing = allocationGenesis();
  missing.validators[0]!.operatorPolicy = polHex(3);
  assert.throws(() => checkGenesisValidatorAllocations(missing, registryForProfile('mainnet')), /no genesis account/);

  const duplicateKey = allocationGenesis();
  duplicateKey.validators[1]!.consKey = duplicateKey.validators[0]!.consKey;
  assert.throws(() => checkGenesisValidatorAllocations(duplicateKey, registryForProfile('mainnet')), /duplicate consensus key/);

  const zeroPower = allocationGenesis();
  zeroPower.params = { ...zeroPower.params, minSelfBond: '1', powerReduction: zeroPower.validators[0]!.selfBond };
  zeroPower.validators[0]!.selfBond = '1';
  assert.throws(() => checkGenesisValidatorAllocations(zeroPower, registryForProfile('mainnet')), /below minSelfBond|zero voting power/);
});

test('validator allocation review enforces maxValidators and aggregate u64 voting power', () => {
  const tooMany = allocationGenesis();
  tooMany.params = { ...tooMany.params, maxValidators: 1 };
  assert.throws(() => checkGenesisValidatorAllocations(tooMany, registryForProfile('mainnet')), /exceeds maxValidators/);

  const overflow = allocationGenesis();
  overflow.genesisSupply = (U64_MAX + 1n).toString();
  overflow.validators[0]!.selfBond = U64_MAX.toString();
  overflow.validators[1]!.selfBond = '1';
  overflow.params = { ...overflow.params, minSelfBond: '1', powerReduction: '1' };
  assert.throws(() => checkGenesisValidatorAllocations(overflow, registryForProfile('mainnet')), /total active voting power exceeds u64/);
});

test('genesis maturity horizon review catches u64 overflow without changing genesis parsing', () => {
  const g = allocationGenesis();
  g.genesisTimeMs = 1;
  g.params = { ...g.params, unbondingMs: U64_MAX.toString(), evidenceMaxAgeMs: '0', trustPeriodMs: '1' };
  assert.doesNotThrow(() => parseGenesis(JSON.stringify(g)));
  assert.throws(() => checkGenesisMaturityHorizon(g), /u64 maturity timestamp range/);
});

test('genesis amounts must be canonical decimal strings no greater than U128_MAX', () => {
  const reg = registryForProfile('devnet');
  const malformed = ['', '0x10', ' 5', '5 ', '+5', '-100', '01', '1.5', '1e3'];
  const tooBig = (U128_MAX + 1n).toString();
  const cases: [string, (g: Genesis, v: string) => void, (g: Genesis) => unknown][] = [
    ['balance', (g, v) => (g.accounts[0]!.balance = v), (g) => genesisAccountIds(g, reg)],
    ['selfBond', (g, v) => (g.validators[0]!.selfBond = v), (g) => genesisValidators(g, reg)],
    ['balance/supply', (g, v) => (g.accounts[0]!.balance = v), checkGenesisSupply],
    ['selfBond/supply', (g, v) => (g.validators[0]!.selfBond = v), checkGenesisSupply],
    ['reserve', (g, v) => (g.reserve = v), checkGenesisSupply],
    ['genesisSupply', (g, v) => (g.genesisSupply = v), checkGenesisSupply],
  ];
  for (const [name, set, run] of cases) {
    for (const bad of malformed) {
      const g = baseGenesis();
      set(g, bad);
      assert.throws(() => run(g), TypeError, `${name} ${JSON.stringify(bad)}`);
    }
    const g = baseGenesis();
    set(g, tooBig);
    assert.throws(() => run(g), RangeError, `${name} U128_MAX+1`);
  }
  // U128_MAX itself is accepted by the parsers.
  const max = baseGenesis();
  max.accounts[0]!.balance = U128_MAX.toString();
  assert.equal(genesisAccountIds(max, reg)[0]!.balance, U128_MAX);
  // The negative-balance attack: -100 offset by an inflated reserve must not balance.
  const attack = baseGenesis();
  attack.accounts[0]!.balance = '-100';
  attack.reserve = '800';
  assert.throws(() => checkGenesisSupply(attack), TypeError);
});
