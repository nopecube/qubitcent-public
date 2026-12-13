// Test fixture: real QC-SUITE-1 keys and signed transactions, generated once and cached on disk.
// Signing SLH-DSA-192s is slow (~0.6 s per signature on OpenSSL), so tests must not sign in loops.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromHex, hex } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { CTX, TX_TYPE } from '../src/constants.ts';
import { ALGOS } from '../src/crypto/algos.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { headerHash, voteSignBytes } from '../src/consensus/codec.ts';
import type { Header } from '../src/consensus/types.ts';
import { ValidatorSet } from '../src/consensus/validator-set.ts';
import { sha256 } from '../src/hash.ts';
import { consKeyOf, consSign, suiteKeygen, suiteSign } from '../src/crypto/suite-ops.ts';
import { QC_SUITE_1, QC_SUITE_T2, registryForProfile } from '../src/crypto/suites.ts';
import type { Suite, SuiteKeys } from '../src/crypto/suites.ts';
import type { BlockContext } from '../src/execute.ts';
import { taggedHash } from '../src/hash.ts';
import { DEFAULT_PARAMS } from '../src/params.ts';
import { accountIdOf, consKeyHash, consKeyPopMessage, policyHash, policyPopMessage, validatorAddress } from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';
import { appHashOf } from '../src/state/apphash.ts';
import { LedgerState } from '../src/state/state.ts';
import type { Account, Validator } from '../src/state/state.ts';
import type { TxBody } from '../src/tx/bodies.ts';
import { encodeBody, encodeM, encodeTx } from '../src/tx/codec.ts';

/** Bump when the fixture's contents change; a cached file with another version is regenerated. */
export const FIXTURE_VERSION = '5';

/** Fee ceiling of every fixture transaction: above the fee of any of them, so only the tests that mean to fail E_FEE do. */
export const FIXTURE_MAX_FEE = 10_000_000n;
/** Expiry height of every fixture transaction. */
export const FIXTURE_EXPIRY = 1000n;
/** Amount moved by the fixture transfers. */
export const FIXTURE_AMOUNT = 1_000_000n;
/** Self-bond of the VALIDATOR_CREATE fixtures (the default minimum, 10 000 QC). */
export const FIXTURE_SELF_BOND = 10_000n * 100_000_000n;
/** Bond and unbond amounts of the VALIDATOR_BOND / VALIDATOR_UNBOND fixtures. */
export const FIXTURE_BOND = 5000n;
export const FIXTURE_UNBOND = 3000n;
/** An account id no fixture key controls: the recipient of 'transferNewSeq4'. */
export const FIXTURE_NEW_ACCOUNT = taggedHash('qubitcent/fixture/new-account/1');

/**
 * Names of the signed transactions. Unless stated otherwise the sender is alice (QC-SUITE-1), the
 * sequence is 1 with no reveal (epoch 0), the signer is the sender's own key pair, and the validity
 * of a PoP is part of the name.
 */
export const TX_NAMES = [
  'transferSelf', // alice -> alice
  'transferZero', // alice -> bob, amount 0
  'rotateToBob', // POLICY_ROTATE to bob's policy, good PoP
  'rotateBadPop', // same body, zero-filled PoP
  'rotateSame', // POLICY_ROTATE to alice's own policy, zero-filled PoP
  'rotateToCarol', // POLICY_ROTATE to carol's QC-SUITE-T2 policy, good PoP
  'carolTransfer', // carol (QC-SUITE-T2, sequence 0) -> bob
  'carolRotateToAlice', // carol (sequence 0) rotates to alice's policy, good PoP by alice's keys
  'createGood', // VALIDATOR_CREATE with val1, good PoP, self-bond FIXTURE_SELF_BOND
  'createBadPop', // same body, zero-filled PoP
  'createLowBond', // self-bond 1, zero-filled PoP
  'bond', // VALIDATOR_BOND FIXTURE_BOND
  'bondZero', // VALIDATOR_BOND 0
  'unbond', // VALIDATOR_UNBOND FIXTURE_UNBOND
  'unbondZero', // VALIDATOR_UNBOND 0
  'rotateKey', // VALIDATOR_ROTATE_KEY to val2, good PoP for key epoch 1
  'rotateKeyBadPop', // same body, zero-filled PoP
  'transferSeq1ByBob', // the M of transferSeq1 signed with bob's keys (a foreign key pair)
  'rotatePopByOldKeys', // POLICY_ROTATE to bob's policy, PoP signed by alice's (old) keys instead of bob's
  'oldKeysSpend', // after rotateToBob: alice -> bob, sequence 2, epoch 1, bob's policy hash, signed with alice's (old) keys
  'newKeysSpend', // the same M signed with bob's keys, the policy in force after rotateToBob
  // Lane of alice's transactions in sequence order (AT-7): transferSeq0Reveal, createGood, then these.
  'unbondSeq2', // VALIDATOR_UNBOND FIXTURE_UNBOND, sequence 2
  'bondSeq3', // VALIDATOR_BOND FIXTURE_BOND, sequence 3
  'transferNewSeq4', // alice -> FIXTURE_NEW_ACCOUNT, sequence 4
  'transferSelfSeq5', // alice -> alice, sequence 5
  'unbondSeq6', // VALIDATOR_UNBOND FIXTURE_UNBOND, sequence 6
  'rotateKeySeq7', // VALIDATOR_ROTATE_KEY to val2, good PoP for key epoch 1, sequence 7
  // Lane of bob's transactions (AT-7): first spend, rotation to carol's policy, spend with carol's keys.
  'bobRevealSeq0', // bob -> alice, sequence 0, reveals bob's P0
  'bobRotateToCarolSeq1', // bob rotates to carol's QC-SUITE-T2 policy, sequence 1, good PoP by carol's keys
  'bobAsCarolSeq2', // bob -> alice, sequence 2, epoch 1, carol's policy hash, signed with carol's keys
] as const;
export type TxName = (typeof TX_NAMES)[number];

// ---------------------------------------------------------------- consensus fixtures (Task 14)

/** Time of the fixture's height-1 block. */
export const FIXTURE_H1_TIME = 1_700_000_000_000n;
/** Timestamps of the precommits of consensus key i (distinct, all after FIXTURE_H1_TIME). */
export const FIXTURE_PRECOMMIT_TIMES: readonly bigint[] = [1_700_000_001_000n, 1_700_000_002_000n, 1_700_000_003_000n, 1_700_000_004_000n];
/** Timestamp of the NIL precommit of consensus key 0. */
export const FIXTURE_NIL_TIME = 1_700_000_001_500n;
/** Timestamp of the two conflicting prevotes of consensus key 0. */
export const FIXTURE_PREVOTE_TIME = 1_700_000_000_500n;
/** A block id other than the height-1 block's: the second prevote of the conflicting pair. */
export const FIXTURE_OTHER_BLOCK_ID = sha256(Uint8Array.from([0x6f, 0x74, 0x68, 0x65, 0x72]));

/** Deterministic height-1 header of the fixture chain; its hash B1 is what the fixture votes sign. */
export const fixtureHeader1 = (chainId: Bytes): Header => {
  const label = (s: string): Bytes => sha256(new TextEncoder().encode(`qubitcent/fixture/h1/${s}`));
  return {
    chainId,
    height: 1n,
    timeMs: FIXTURE_H1_TIME,
    lastBlockId: new Uint8Array(32),
    lastCommitHash: sha256(),
    dataHash: sha256(),
    validatorsHash: label('validators'),
    nextValidatorsHash: label('next-validators'),
    appHash: taggedHash('qubitcent/fixture/h1/app'),
    lastResultsHash: sha256(),
    evidenceHash: sha256(),
    proposerAddress: label('proposer').slice(0, 20),
  };
};

// ---------------------------------------------------------------- light-client chain (Task 15)
// The deterministic layout lives here so that generate() can sign it; light-chain.ts assembles the blocks.

/** Heights of the light-client test chain. */
export const LIGHT_HEIGHTS = 6;
/** Equal power of the light-chain validators V1..V7. */
export const LIGHT_POWER = 10n;
/** Header time of light-chain height h (strictly increasing). */
export const lightTime = (h: bigint): bigint => 1_800_000_000_000n + (h - 1n) * 5_000n;
/** Timestamp of the precommit of key k (V1 = 0) at light-chain height h. */
export const lightPrecommitTime = (h: bigint, k: number): bigint => lightTime(h) + 1_000n + BigInt(k);
/**
 * Members of the validator set at each height, as indices of V1..V7 (V1 = 0): S1 = {V1, V2, V3, V4} at
 * heights 1-2, S2 = {V1, V2, V5, V6} at 3-4, S3 = {V3, V5, V6, V7} at 5-6. Height 6's next set is S3.
 */
export const LIGHT_SET_MEMBERS: readonly (readonly number[])[] = [
  [0, 1, 2, 3],
  [0, 1, 2, 3],
  [0, 1, 4, 5],
  [0, 1, 4, 5],
  [2, 4, 5, 6],
  [2, 4, 5, 6],
];
/**
 * The three COMMIT signers of each height (the fourth member is ABSENT). Height 3 includes V1 and V2, so
 * skipping 1 -> 3 has 1/2 overlap with S1; height 6 is V5, V6, V7, so 1 -> 6 has none and bisects through 3.
 */
export const LIGHT_SIGNERS: readonly (readonly number[])[] = [
  [0, 1, 2],
  [1, 2, 3],
  [0, 1, 4],
  [1, 4, 5],
  [2, 4, 5],
  [4, 5, 6],
];

const lightSet = (keys: readonly SuiteKeys[], members: readonly number[]): ValidatorSet =>
  new ValidatorSet(
    members.map((k) => {
      const consKey = consKeyOf(keys[k]!);
      return { address: validatorAddress(consKey), consKey, power: LIGHT_POWER, priority: 0n };
    }),
  );

/** The validator set and the next validator set of each height (index h - 1). */
export const lightSets = (keys: readonly SuiteKeys[]): { validators: ValidatorSet; next: ValidatorSet }[] =>
  LIGHT_SET_MEMBERS.map((m, i) => ({
    validators: lightSet(keys, m),
    next: lightSet(keys, LIGHT_SET_MEMBERS[Math.min(i + 1, LIGHT_HEIGHTS - 1)]!),
  }));

/**
 * The light chain's fixed ledger state: `revealed` has its policy set (balance 1 000 000, sequence 3);
 * `unrevealed` has no policy (balance 500, sequence 0) and the id accountIdOf(chainId, P0) of its keys.
 */
export const lightStateOf = (chainId: Bytes, revealed: SuiteKeys, unrevealed: SuiteKeys): LedgerState => {
  const s = new LedgerState();
  const p = policyOf(revealed);
  putAccount(s, accountOf(accountIdOf(chainId, p), p, { balance: 1_000_000n, sequence: 3n }));
  putAccount(s, accountOf(accountIdOf(chainId, policyOf(unrevealed)), null, { balance: 500n, sequence: 0n }));
  return withBalancedSupply(s);
};

/** The six headers, chained by lastBlockId; every one carries `appHash`. Other hashes are fixed fillers. */
export const lightHeaders = (chainId: Bytes, keys: readonly SuiteKeys[], appHash: Bytes): Header[] => {
  const sets = lightSets(keys);
  const headers: Header[] = [];
  for (let i = 0; i < LIGHT_HEIGHTS; i++) {
    const height = BigInt(i + 1);
    headers.push({
      chainId,
      height,
      timeMs: lightTime(height),
      lastBlockId: i === 0 ? new Uint8Array(32) : headerHash(headers[i - 1]!),
      lastCommitHash: sha256(),
      dataHash: sha256(),
      validatorsHash: sets[i]!.validators.hash(),
      nextValidatorsHash: sets[i]!.next.hash(),
      appHash,
      lastResultsHash: sha256(),
      evidenceHash: sha256(),
      proposerAddress: sets[i]!.validators.validators[0]!.address,
    });
  }
  return headers;
};

export interface Fixture {
  version: string;
  chainId: Bytes;
  alice: SuiteKeys;
  bob: SuiteKeys;
  /** QC-SUITE-T2 keys (devnet-only suite). */
  carol: SuiteKeys;
  /** Two QC-SUITE-1 key sets used as consensus keys. */
  val1: SuiteKeys;
  val2: SuiteKeys;
  /** Four QC-SUITE-1 key pairs used as validators of the consensus tests. */
  cons: SuiteKeys[];
  /** precommits[i]: key i's precommit for B1 = headerHash(fixtureHeader1) at height 1, round 0, timestamp FIXTURE_PRECOMMIT_TIMES[i]. */
  precommits: Bytes[];
  /** Key 0's NIL precommit at height 1, round 0, timestamp FIXTURE_NIL_TIME. */
  nilPrecommit: Bytes;
  /** Key 0's prevotes at height 1, round 0, timestamp FIXTURE_PREVOTE_TIME: for B1 and for FIXTURE_OTHER_BLOCK_ID. */
  prevoteB1: Bytes;
  prevoteOther: Bytes;
  /** Seven QC-SUITE-1 key pairs V1..V7: the validators of the light-client test chain. */
  lightVals: SuiteKeys[];
  /**
   * lightPrecommits[h - 1][j]: the precommit of key LIGHT_SIGNERS[h - 1][j] for the light-chain header of
   * height h (lightHeaders over the state lightStateOf(chainId, alice, bob)), round 0, at lightPrecommitTime.
   */
  lightPrecommits: Bytes[][];
  /** Alice's first spend: TRANSFER alice -> bob, sequence 0, epoch 0, with reveal of P0. */
  transferSeq0Reveal: Bytes;
  /** Alice's second spend: TRANSFER alice -> bob, sequence 1, no reveal. */
  transferSeq1: Bytes;
  /** The signed transactions listed in TX_NAMES. */
  tx: Record<TxName, Bytes>;
}

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), '.fixtures.json');

interface StoredKeys {
  suiteId: number;
  aPub: string;
  aSec: string;
  bPub: string;
  bSec: string;
}
interface Stored {
  version: string;
  chainId: string;
  alice: StoredKeys;
  bob: StoredKeys;
  carol: StoredKeys;
  val1: StoredKeys;
  val2: StoredKeys;
  cons: StoredKeys[];
  precommits: string[];
  nilPrecommit: string;
  prevoteB1: string;
  prevoteOther: string;
  lightVals: StoredKeys[];
  lightPrecommits: string[][];
  transferSeq0Reveal: string;
  transferSeq1: string;
  tx: Record<string, string>;
}

const storeKeys = (k: SuiteKeys): StoredKeys => ({
  suiteId: k.suiteId,
  aPub: hex(k.a.publicKey),
  aSec: hex(k.a.secretKey),
  bPub: hex(k.b.publicKey),
  bSec: hex(k.b.secretKey),
});
const loadKeys = (s: StoredKeys): SuiteKeys => ({
  suiteId: s.suiteId,
  a: { publicKey: fromHex(s.aPub), secretKey: fromHex(s.aSec) },
  b: { publicKey: fromHex(s.bPub), secretKey: fromHex(s.bSec) },
});
export const policyOf = (k: SuiteKeys): Policy => ({ suiteId: k.suiteId, pkA: k.a.publicKey, pkB: k.b.publicKey });

const tryRead = (): Fixture | null => {
  let s: Stored;
  try {
    s = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Stored;
  } catch {
    return null; // missing or unparsable: regenerate
  }
  if (s.version !== FIXTURE_VERSION) return null;
  try {
    const tx = {} as Record<TxName, Bytes>;
    for (const name of TX_NAMES) {
      const h = s.tx[name];
      if (h === undefined) return null;
      tx[name] = fromHex(h);
    }
    return {
      version: s.version,
      chainId: fromHex(s.chainId),
      alice: loadKeys(s.alice),
      bob: loadKeys(s.bob),
      carol: loadKeys(s.carol),
      val1: loadKeys(s.val1),
      val2: loadKeys(s.val2),
      cons: s.cons.map(loadKeys),
      precommits: s.precommits.map(fromHex),
      nilPrecommit: fromHex(s.nilPrecommit),
      prevoteB1: fromHex(s.prevoteB1),
      prevoteOther: fromHex(s.prevoteOther),
      lightVals: s.lightVals.map(loadKeys),
      lightPrecommits: s.lightPrecommits.map((row) => row.map(fromHex)),
      transferSeq0Reveal: fromHex(s.transferSeq0Reveal),
      transferSeq1: fromHex(s.transferSeq1),
      tx,
    };
  } catch {
    return null;
  }
};

/** Temp file in the same directory, fsync, then rename over the target: readers never see a partial file. */
const writeAtomic = (path: string, data: string): void => {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    // On Windows the rename can fail while another process holds the target open; if a valid
    // file from a concurrent generator is already there, that is just as good.
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    if (tryRead() === null) throw e;
  }
};

const filler = (n: number): Bytes => new Uint8Array(n);
const popFiller = (suite: Suite): { popSigA: Bytes; popSigB: Bytes } => ({
  popSigA: filler(ALGOS[suite.algoA].sigLen),
  popSigB: filler(ALGOS[suite.algoB].sigLen),
});
const consPopFiller = (): { popSigA: Bytes; popSigB: Bytes } => popFiller(QC_SUITE_1);
const splitConsSig = (sig: Bytes): { popSigA: Bytes; popSigB: Bytes } => {
  const n = ALGOS[QC_SUITE_1.algoA].sigLen;
  return { popSigA: sig.slice(0, n), popSigB: sig.slice(n) };
};

const generate = async (): Promise<Fixture> => {
  const backend = createOpensslBackend();
  const chainId = taggedHash('qubitcent/fixture/1');
  const [alice, bob, carol, val1, val2, ...rest] = await Promise.all([
    suiteKeygen(backend, QC_SUITE_1),
    suiteKeygen(backend, QC_SUITE_1),
    suiteKeygen(backend, QC_SUITE_T2),
    suiteKeygen(backend, QC_SUITE_1),
    suiteKeygen(backend, QC_SUITE_1),
    // Four consensus keys (Task 14), then the seven light-chain validators V1..V7 (Task 15).
    ...Array.from({ length: 4 + 7 }, () => suiteKeygen(backend, QC_SUITE_1)),
  ]);
  const cons = rest.slice(0, 4);
  const lightVals = rest.slice(4);
  const p0 = policyOf(alice);
  const bobPolicy = policyOf(bob);
  const carolPolicy = policyOf(carol);
  const aliceId = accountIdOf(chainId, p0);
  const bobId = accountIdOf(chainId, bobPolicy);
  const carolId = accountIdOf(chainId, carolPolicy);

  type Signer = { keys: SuiteKeys; suite: Suite };
  /**
   * Signs M with `o.signer` (default: the sender's own keys). The header names `o.policy` (default:
   * the sender's P0) at epoch `o.epoch` (default 0); `reveal` is only for a first spend.
   */
  const signed = async (
    sender: Signer & { id: Bytes },
    body: TxBody,
    o: { sequence: bigint; reveal?: Policy | null; epoch?: number; policy?: Policy; signer?: Signer },
  ): Promise<Bytes> => {
    const txType = TX_TYPE[body.type as keyof typeof TX_TYPE];
    const m = encodeM(
      {
        chainId,
        txType,
        accountId: sender.id,
        policyEpoch: o.epoch ?? 0,
        policyHash: policyHash(o.policy ?? policyOf(sender.keys)),
        sequence: o.sequence,
        expiryHeight: FIXTURE_EXPIRY,
        maxFee: FIXTURE_MAX_FEE,
      },
      encodeBody(body),
    );
    const signer = o.signer ?? sender;
    const { sigA, sigB } = await suiteSign(backend, signer.suite, signer.keys, m, CTX.tx);
    return encodeTx(m, { suiteId: signer.suite.id, sigA, sigB, reveal: o.reveal ?? null });
  };
  const A = { keys: alice, suite: QC_SUITE_1, id: aliceId };
  const B = { keys: bob, suite: QC_SUITE_1, id: bobId };
  const C = { keys: carol, suite: QC_SUITE_T2, id: carolId };
  const transfer = (to: Bytes, amount: bigint): TxBody => ({ type: 'TRANSFER', recipient: to, amount });

  const policyPop = async (signer: SuiteKeys, suite: Suite, sender: Bytes, oldP: Policy, newP: Policy, epoch: number) =>
    suiteSign(backend, suite, signer, policyPopMessage(chainId, sender, policyHash(oldP), policyHash(newP), epoch), CTX.pop).then(
      (s) => ({ popSigA: s.sigA, popSigB: s.sigB }),
    );
  const keyPop = async (signer: SuiteKeys, key: Bytes, epoch: number) =>
    splitConsSig(await consSign(backend, signer, consKeyPopMessage(chainId, aliceId, key, epoch), CTX.pop));

  const key1 = consKeyOf(val1);
  const key2 = consKeyOf(val2);
  const [bobPop, carolPop, alicePop, create1Pop, rotate2Pop, oldKeysPop, bobToCarolPop] = await Promise.all([
    policyPop(bob, QC_SUITE_1, aliceId, p0, bobPolicy, 1),
    policyPop(carol, QC_SUITE_T2, aliceId, p0, carolPolicy, 1),
    policyPop(alice, QC_SUITE_1, carolId, carolPolicy, p0, 1),
    keyPop(val1, key1, 0),
    keyPop(val2, key2, 1),
    policyPop(alice, QC_SUITE_1, aliceId, p0, bobPolicy, 1),
    policyPop(carol, QC_SUITE_T2, bobId, bobPolicy, carolPolicy, 1),
  ]);

  const [transferSeq0Reveal, transferSeq1] = await Promise.all([
    signed(A, transfer(bobId, FIXTURE_AMOUNT), { sequence: 0n, reveal: p0 }),
    signed(A, transfer(bobId, FIXTURE_AMOUNT), { sequence: 1n }),
  ]);

  const specs: Record<TxName, Promise<Bytes>> = {
    transferSelf: signed(A, transfer(aliceId, FIXTURE_AMOUNT), { sequence: 1n }),
    transferZero: signed(A, transfer(bobId, 0n), { sequence: 1n }),
    rotateToBob: signed(A, { type: 'POLICY_ROTATE', newPolicy: bobPolicy, ...bobPop }, { sequence: 1n }),
    rotateBadPop: signed(A, { type: 'POLICY_ROTATE', newPolicy: bobPolicy, ...popFiller(QC_SUITE_1) }, { sequence: 1n }),
    rotateSame: signed(A, { type: 'POLICY_ROTATE', newPolicy: p0, ...popFiller(QC_SUITE_1) }, { sequence: 1n }),
    rotateToCarol: signed(A, { type: 'POLICY_ROTATE', newPolicy: carolPolicy, ...carolPop }, { sequence: 1n }),
    carolTransfer: signed(C, transfer(bobId, FIXTURE_AMOUNT), { sequence: 0n }),
    carolRotateToAlice: signed(C, { type: 'POLICY_ROTATE', newPolicy: p0, ...alicePop }, { sequence: 0n }),
    createGood: signed(A, { type: 'VALIDATOR_CREATE', consKey: key1, ...create1Pop, selfBond: FIXTURE_SELF_BOND }, { sequence: 1n }),
    createBadPop: signed(A, { type: 'VALIDATOR_CREATE', consKey: key1, ...consPopFiller(), selfBond: FIXTURE_SELF_BOND }, { sequence: 1n }),
    createLowBond: signed(A, { type: 'VALIDATOR_CREATE', consKey: key1, ...consPopFiller(), selfBond: 1n }, { sequence: 1n }),
    bond: signed(A, { type: 'VALIDATOR_BOND', amount: FIXTURE_BOND }, { sequence: 1n }),
    bondZero: signed(A, { type: 'VALIDATOR_BOND', amount: 0n }, { sequence: 1n }),
    unbond: signed(A, { type: 'VALIDATOR_UNBOND', amount: FIXTURE_UNBOND }, { sequence: 1n }),
    unbondZero: signed(A, { type: 'VALIDATOR_UNBOND', amount: 0n }, { sequence: 1n }),
    rotateKey: signed(A, { type: 'VALIDATOR_ROTATE_KEY', consKey: key2, ...rotate2Pop }, { sequence: 1n }),
    rotateKeyBadPop: signed(A, { type: 'VALIDATOR_ROTATE_KEY', consKey: key2, ...consPopFiller() }, { sequence: 1n }),
    transferSeq1ByBob: signed(A, transfer(bobId, FIXTURE_AMOUNT), { sequence: 1n, signer: B }),
    rotatePopByOldKeys: signed(A, { type: 'POLICY_ROTATE', newPolicy: bobPolicy, ...oldKeysPop }, { sequence: 1n }),
    oldKeysSpend: signed(A, transfer(bobId, FIXTURE_AMOUNT), { sequence: 2n, epoch: 1, policy: bobPolicy }),
    newKeysSpend: signed(A, transfer(bobId, FIXTURE_AMOUNT), { sequence: 2n, epoch: 1, policy: bobPolicy, signer: B }),
    unbondSeq2: signed(A, { type: 'VALIDATOR_UNBOND', amount: FIXTURE_UNBOND }, { sequence: 2n }),
    bondSeq3: signed(A, { type: 'VALIDATOR_BOND', amount: FIXTURE_BOND }, { sequence: 3n }),
    transferNewSeq4: signed(A, transfer(FIXTURE_NEW_ACCOUNT, FIXTURE_AMOUNT), { sequence: 4n }),
    transferSelfSeq5: signed(A, transfer(aliceId, FIXTURE_AMOUNT), { sequence: 5n }),
    unbondSeq6: signed(A, { type: 'VALIDATOR_UNBOND', amount: FIXTURE_UNBOND }, { sequence: 6n }),
    rotateKeySeq7: signed(A, { type: 'VALIDATOR_ROTATE_KEY', consKey: key2, ...rotate2Pop }, { sequence: 7n }),
    bobRevealSeq0: signed(B, transfer(aliceId, FIXTURE_AMOUNT), { sequence: 0n, reveal: bobPolicy }),
    bobRotateToCarolSeq1: signed(B, { type: 'POLICY_ROTATE', newPolicy: carolPolicy, ...bobToCarolPop }, { sequence: 1n }),
    bobAsCarolSeq2: signed(B, transfer(aliceId, FIXTURE_AMOUNT), { sequence: 2n, epoch: 1, policy: carolPolicy, signer: C }),
  };
  const tx = {} as Record<TxName, Bytes>;
  const done = await Promise.all(TX_NAMES.map((n) => specs[n]));
  TX_NAMES.forEach((n, i) => (tx[n] = done[i]!));

  const b1 = headerHash(fixtureHeader1(chainId));
  const sign = (k: SuiteKeys, type: 1 | 2, blockId: Bytes | null, timestampMs: bigint) =>
    consSign(backend, k, voteSignBytes(chainId, { type, height: 1n, round: 0, blockId, timestampMs }), CTX.cons);
  const lightHdrs = lightHeaders(chainId, lightVals, appHashOf(lightStateOf(chainId, alice, bob)));
  const signLight = (hd: Header, k: number): Promise<Bytes> =>
    consSign(
      backend,
      lightVals[k]!,
      voteSignBytes(chainId, { type: 2, height: hd.height, round: 0, blockId: headerHash(hd), timestampMs: lightPrecommitTime(hd.height, k) }),
      CTX.cons,
    );
  const [precommits, nilPrecommit, prevoteB1, prevoteOther, lightPrecommits] = await Promise.all([
    Promise.all(cons.map((k, i) => sign(k, 2, b1, FIXTURE_PRECOMMIT_TIMES[i]!))),
    sign(cons[0]!, 2, null, FIXTURE_NIL_TIME),
    sign(cons[0]!, 1, b1, FIXTURE_PREVOTE_TIME),
    sign(cons[0]!, 1, FIXTURE_OTHER_BLOCK_ID, FIXTURE_PREVOTE_TIME),
    Promise.all(lightHdrs.map((hd, i) => Promise.all(LIGHT_SIGNERS[i]!.map((k) => signLight(hd, k))))),
  ]);

  const fixture: Fixture = {
    version: FIXTURE_VERSION,
    chainId,
    alice,
    bob,
    carol,
    val1,
    val2,
    cons,
    precommits,
    nilPrecommit,
    prevoteB1,
    prevoteOther,
    lightVals,
    lightPrecommits,
    transferSeq0Reveal,
    transferSeq1,
    tx,
  };
  const stored: Stored = {
    version: FIXTURE_VERSION,
    chainId: hex(chainId),
    alice: storeKeys(alice),
    bob: storeKeys(bob),
    carol: storeKeys(carol),
    val1: storeKeys(val1),
    val2: storeKeys(val2),
    cons: cons.map(storeKeys),
    precommits: precommits.map(hex),
    nilPrecommit: hex(nilPrecommit),
    prevoteB1: hex(prevoteB1),
    prevoteOther: hex(prevoteOther),
    lightVals: lightVals.map(storeKeys),
    lightPrecommits: lightPrecommits.map((row) => row.map(hex)),
    transferSeq0Reveal: hex(transferSeq0Reveal),
    transferSeq1: hex(transferSeq1),
    tx: Object.fromEntries(TX_NAMES.map((n) => [n, hex(tx[n])])),
  };
  writeAtomic(FIXTURE_PATH, JSON.stringify(stored));
  return fixture;
};

let cached: Promise<Fixture> | undefined;

/** Loads the cached fixture, or generates and caches it on first use. */
export const getFixture = (): Promise<Fixture> => (cached ??= Promise.resolve(tryRead() ?? generate()));

// ---------------------------------------------------------------- ledger states for the execution tests

/** Default balance of builder accounts: room for every fee, self-bond and transfer the tests make. */
export const FIXTURE_BALANCE = 10n ** 13n;

/** Account ids of the fixture's key holders. */
export const fixtureIds = (f: Fixture): { alice: Bytes; bob: Bytes; carol: Bytes } => ({
  alice: accountIdOf(f.chainId, policyOf(f.alice)),
  bob: accountIdOf(f.chainId, policyOf(f.bob)),
  carol: accountIdOf(f.chainId, policyOf(f.carol)),
});

export const accountOf = (id: Bytes, policy: Policy | null, o: Partial<Account> = {}): Account => ({
  id,
  balance: FIXTURE_BALANCE,
  sequence: 0n,
  policyEpoch: 0,
  policy,
  createdHeight: 0n,
  ...o,
});

/** A validator bonded at twice the minimum, so one fixture unbond leaves it in the active set. */
export const validatorOf = (operator: Bytes, consKey: Bytes, o: Partial<Validator> = {}): Validator => ({
  operator,
  consKey,
  keyEpoch: 0,
  pendingKey: null,
  bond: 2n * FIXTURE_SELF_BOND,
  jailedUntilMs: 0n,
  tombstoned: false,
  createdHeight: 0n,
  missedHeights: [],
  ...o,
});

/** A validator whose operator id and consensus key are synthetic: no key pair exists for them. */
export const syntheticValidator = (n: number, o: Partial<Validator> = {}): Validator =>
  validatorOf(taggedHash('qubitcent/fixture/operator/1', Uint8Array.of(n)), new Uint8Array(2000).fill(n), o);

export const putAccount = (s: LedgerState, a: Account): void => {
  s.accounts.set(hex(a.id), a);
};

/** Adds the validator and its consKeyOwners record; an operator without an account gets one. */
export const putValidator = (s: LedgerState, v: Validator): void => {
  s.validators.set(hex(v.operator), v);
  s.consKeyOwners.set(hex(consKeyHash(v.consKey)), { operator: hex(v.operator), address: hex(validatorAddress(v.consKey)) });
  if (s.account(v.operator) === undefined) putAccount(s, accountOf(v.operator, null));
};

/** Sets genesisSupply so that the supply equation (I4) holds for the state as built. */
export const withBalancedSupply = (s: LedgerState): LedgerState => {
  s.globals.genesisSupply = s.supplyLeft() - s.globals.minted + s.globals.burned;
  return s;
};

const ctxBackend = createOpensslBackend();
const DEVNET_REGISTRY = registryForProfile('devnet');

/** A block on the fixture chain: devnet suites, default params, OpenSSL, no commit info and no evidence. */
export const blockCtx = (f: Fixture, height: bigint, timeMs: bigint, o: Partial<BlockContext> = {}): BlockContext => ({
  height,
  timeMs,
  chainId: f.chainId,
  registry: DEVNET_REGISTRY,
  params: DEFAULT_PARAMS,
  backend: ctxBackend,
  lastCommit: [],
  misbehavior: [],
  ...o,
});
