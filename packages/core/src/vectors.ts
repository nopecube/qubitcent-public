// Test-vector generation and the core-side view of a decoded transaction. Pure: no file I/O (that lives in
// packages/cli/src/vectors.ts), so this module stays browser-safe.
import { concat, hex } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import { CTX, TX_TYPE } from './constants.ts';
import { ALGOS } from './crypto/algos.ts';
import { consKeyOf, consSign, suiteSign } from './crypto/suite-ops.ts';
import { QC_SUITE_1, QC_SUITE_T2 } from './crypto/suites.ts';
import type { SuiteKeys, SuiteRegistry } from './crypto/suites.ts';
import type { CryptoBackend } from './crypto/types.ts';
import { sha3_384 } from './hash.ts';
import { accountIdOf, consKeyPopMessage, encodePolicy, policyHash, policyPopMessage } from './policy.ts';
import type { Policy } from './policy.ts';
import { staticCheck } from './validate.ts';
import type { TxBody } from './tx/bodies.ts';
import { encodeBody, encodeM, encodeTx, txTypeName } from './tx/codec.ts';
import type { DecodedTx } from './tx/types.ts';

export type VectorProfile = 'devnet' | 'testnet';
export type VectorCode = 'E_SIZE' | 'E_DECODE' | 'E_CHAIN' | 'E_TYPE';

/**
 * The fields both decoders report. Integers wider than 32 bits are decimal strings; byte fields up to 64
 * bytes are lowercase hex; longer ones are "<length>:<sha3-384 hex>". A signature pair is one field
 * (`popSigs` = sigA || sigB) because the suite table the second decoder gets only knows the package length.
 */
export interface VectorFields {
  txType: number;
  typeName: string;
  chainIdHex: string;
  accountIdHex: string;
  policyEpoch: number;
  policyHashHex: string;
  sequence: string;
  expiryHeight: string;
  maxFee: string;
  body: Record<string, string>;
  suiteId: number;
  reveal: boolean;
  txIdHex: string;
  size: number;
}

export type VectorExpect =
  | { ok: true; txId: string; wtxId: string; fields: VectorFields }
  | { ok: false; code: VectorCode; step: 1 | 2 | 3 | 4 };

export interface Vector {
  name: string;
  profile: VectorProfile;
  hex: string;
  expect: VectorExpect;
}

export interface SuiteTableEntry {
  id: number;
  policyLen: number;
  sigPackageLen: number;
}

export interface VectorFile {
  profile: VectorProfile;
  chainIdHex: string;
  suites: SuiteTableEntry[];
  vectors: Vector[];
}

const INLINE_MAX = 64;
const renderBytes = (b: Bytes): string => (b.length <= INLINE_MAX ? hex(b) : `${b.length}:${hex(sha3_384(b))}`);

const bodyFields = (body: TxBody): Record<string, string> => {
  switch (body.type) {
    case 'TRANSFER':
      return { recipient: renderBytes(body.recipient), amount: body.amount.toString() };
    case 'TRANSFER_BATCH': {
      const fields: Record<string, string> = { count: String(body.outputs.length) };
      body.outputs.forEach(({ recipient, amount }, i) => {
        fields['recipient' + i] = renderBytes(recipient);
        fields['amount' + i] = amount.toString();
      });
      return fields;
    }
    case 'POLICY_ROTATE':
      return { newPolicy: renderBytes(encodePolicy(body.newPolicy)), popSigs: renderBytes(concat(body.popSigA, body.popSigB)) };
    case 'VALIDATOR_CREATE':
      return {
        consKey: renderBytes(body.consKey),
        popSigs: renderBytes(concat(body.popSigA, body.popSigB)),
        selfBond: body.selfBond.toString(),
      };
    case 'VALIDATOR_BOND':
    case 'VALIDATOR_UNBOND':
      return { amount: body.amount.toString() };
    case 'VALIDATOR_ROTATE_KEY':
      return { consKey: renderBytes(body.consKey), popSigs: renderBytes(concat(body.popSigA, body.popSigB)) };
    case 'UNKNOWN':
      return { raw: renderBytes(body.raw) };
  }
};

/** The core decoder's fields in the shape both decoders share. */
export function fieldsOfDecoded(tx: DecodedTx): VectorFields {
  const h = tx.header;
  return {
    txType: h.txType,
    typeName: txTypeName(h.txType),
    chainIdHex: hex(h.chainId),
    accountIdHex: hex(h.accountId),
    policyEpoch: h.policyEpoch,
    policyHashHex: hex(h.policyHash),
    sequence: h.sequence.toString(),
    expiryHeight: h.expiryHeight.toString(),
    maxFee: h.maxFee.toString(),
    body: bodyFields(tx.body),
    suiteId: tx.witness.suiteId,
    reveal: tx.witness.reveal !== null,
    txIdHex: hex(tx.txId),
    size: tx.bytes.length,
  };
}

/** Core's verdict on validation steps 1-4 for one vector. */
export function coreVerdict(bytes: Bytes, registry: SuiteRegistry, chainId: Bytes): VectorExpect {
  const r = staticCheck(bytes, registry, chainId);
  if (r.ok) return { ok: true, txId: hex(r.tx.txId), wtxId: hex(r.tx.wtxId), fields: fieldsOfDecoded(r.tx) };
  return { ok: false, code: r.code as VectorCode, step: r.step as 1 | 2 | 3 | 4 };
}

/** The registry's suite table as vector files carry it (the second decoder gets its lengths from here). */
export const suiteTable = (registry: SuiteRegistry): SuiteTableEntry[] =>
  [QC_SUITE_1, QC_SUITE_T2]
    .filter((s) => registry.get(s.id) !== undefined)
    .map((s) => ({ id: s.id, policyLen: s.policyLen, sigPackageLen: s.sigPackageLen }));

export interface GenerateInput {
  profile: VectorProfile;
  chainId: Bytes;
  registry: SuiteRegistry;
  backend: CryptoBackend;
  /** At least two QC-SUITE-1 key sets (sender, and a second holder used as rotation target and consensus key); optionally one QC-SUITE-T2 set. */
  keys: SuiteKeys[];
}

// Header offsets used to build corrupted cases.
const OFF = { version: 4, chain: 6, type: 54, bodyLen: 188 } as const;
const HEADER_LEN = 192;
const UNKNOWN_TYPE = 0x7fff;
const FEE_CEILING = 10_000_000n;
const EXPIRY = 1000n;
const AMOUNT = 1_000_000n;
const SELF_BOND = 10_000n * 100_000_000n;
const LIMIT_TRANSFER = 24576;
const LIMIT_OTHER = 49152;

type Want = 'valid' | { code: VectorCode; step: 1 | 2 | 3 | 4 };
interface Case {
  name: string;
  bytes: Bytes;
  want: Want;
}

const patch = (b: Bytes, at: number, ...v: number[]): Bytes => {
  const out = b.slice();
  out.set(v, at);
  return out;
};
const u16 = (n: number): number[] => [n >> 8, n & 0xff];
const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const padTo = (b: Bytes, len: number): Bytes => concat(b, new Uint8Array(len - b.length));

/** Signs real transactions with the given keys and returns valid and corrupted vectors; each one's outcome is checked against core. */
export async function generateVectors(input: GenerateInput): Promise<Vector[]> {
  const { profile, chainId, registry, backend, keys } = input;
  const suite1Keys = keys.filter((k) => k.suiteId === QC_SUITE_1.id);
  const t2Keys = keys.find((k) => k.suiteId === QC_SUITE_T2.id);
  if (suite1Keys.length < 2) throw new RangeError('generateVectors needs two QC-SUITE-1 key sets');
  const [aliceKeys, bobKeys] = suite1Keys as [SuiteKeys, SuiteKeys];
  const policyOf = (k: SuiteKeys): Policy => ({ suiteId: k.suiteId, pkA: k.a.publicKey, pkB: k.b.publicKey });
  const alice = { keys: aliceKeys, suite: QC_SUITE_1, policy: policyOf(aliceKeys), id: accountIdOf(chainId, policyOf(aliceKeys)) };
  const bobPolicy = policyOf(bobKeys);
  const bobId = accountIdOf(chainId, bobPolicy);
  const consKey = consKeyOf(bobKeys);

  const sign = async (
    who: { keys: SuiteKeys; suite: typeof QC_SUITE_1; policy: Policy; id: Bytes },
    body: TxBody,
    o: { sequence: bigint; reveal?: Policy },
  ): Promise<Bytes> => {
    const m = encodeM(
      {
        chainId,
        txType: TX_TYPE[body.type as keyof typeof TX_TYPE],
        accountId: who.id,
        policyEpoch: 0,
        policyHash: policyHash(who.policy),
        sequence: o.sequence,
        expiryHeight: EXPIRY,
        maxFee: FEE_CEILING,
      },
      encodeBody(body),
    );
    const { sigA, sigB } = await suiteSign(backend, who.suite, who.keys, m, CTX.tx);
    return encodeTx(m, { suiteId: who.suite.id, sigA, sigB, reveal: o.reveal ?? null });
  };
  const transfer = (to: Bytes): TxBody => ({ type: 'TRANSFER', recipient: to, amount: AMOUNT });

  const rotatePop = suiteSign(backend, QC_SUITE_1, bobKeys, policyPopMessage(chainId, alice.id, policyHash(alice.policy), policyHash(bobPolicy), 1), CTX.pop);
  const splitCons = (sig: Bytes) => ({ popSigA: sig.slice(0, ALGOS[QC_SUITE_1.algoA].sigLen), popSigB: sig.slice(ALGOS[QC_SUITE_1.algoA].sigLen) });
  const createPop = consSign(backend, bobKeys, consKeyPopMessage(chainId, alice.id, consKey, 0), CTX.pop);
  const rotateKeyPop = consSign(backend, bobKeys, consKeyPopMessage(chainId, alice.id, consKey, 1), CTX.pop);
  const t2Policy = t2Keys === undefined ? undefined : policyOf(t2Keys);
  const t2Signer =
    t2Keys === undefined || t2Policy === undefined
      ? undefined
      : { keys: t2Keys, suite: QC_SUITE_T2, policy: t2Policy, id: accountIdOf(chainId, t2Policy) };

  const [transferTx, revealTx, rotateTx, createTx, bondTx, unbondTx, rotateKeyTx, t2Tx] = await Promise.all([
    sign(alice, transfer(bobId), { sequence: 1n }),
    sign(alice, transfer(bobId), { sequence: 0n, reveal: alice.policy }),
    rotatePop.then((p) => sign(alice, { type: 'POLICY_ROTATE', newPolicy: bobPolicy, popSigA: p.sigA, popSigB: p.sigB }, { sequence: 1n })),
    createPop.then((p) => sign(alice, { type: 'VALIDATOR_CREATE', consKey, ...splitCons(p), selfBond: SELF_BOND }, { sequence: 1n })),
    sign(alice, { type: 'VALIDATOR_BOND', amount: 5000n }, { sequence: 2n }),
    sign(alice, { type: 'VALIDATOR_UNBOND', amount: 3000n }, { sequence: 3n }),
    rotateKeyPop.then((p) => sign(alice, { type: 'VALIDATOR_ROTATE_KEY', consKey, ...splitCons(p) }, { sequence: 4n })),
    t2Signer === undefined ? Promise.resolve(undefined) : sign(t2Signer, transfer(alice.id), { sequence: 0n }),
  ]);

  const batch = await sign(alice, {
    type: 'TRANSFER_BATCH',
    outputs: [1, 2].map(n => ({ recipient: new Uint8Array(48).fill(n), amount: BigInt(n) * AMOUNT })),
  }, { sequence: 0n, reveal: alice.policy });

  const witnessStart = (tx: Bytes): number => HEADER_LEN + new DataView(tx.buffer, tx.byteOffset).getUint32(OFF.bodyLen);
  const witnessOf = transferTx.slice(witnessStart(transferTx));
  /** A well-formed envelope with an unknown tx_type: the header of the transfer, an opaque body, and a real witness. */
  const unknownTypeTx = (bodyLen: number): Bytes =>
    concat(
      patch(patch(transferTx.slice(0, HEADER_LEN), OFF.type, ...u16(UNKNOWN_TYPE)), OFF.bodyLen, ...u32(bodyLen)),
      new Uint8Array(bodyLen).fill(0xab),
      witnessOf,
    );

  const flagAt = transferTx.length - 1; // reveal_flag of a transfer without reveal
  const wStart = witnessStart(transferTx);
  const revealPolicyAt = revealTx.length - QC_SUITE_1.policyLen;
  const decode = (code: VectorCode, step: 1 | 2 | 3 | 4): Want => ({ code, step });
  const E_DECODE = decode('E_DECODE', 2);
  const E_CHAIN = decode('E_CHAIN', 3);

  const cases: Case[] = [
    { name: 'transfer', bytes: transferTx, want: 'valid' },
    { name: 'transfer-batch-reveal', bytes: batch, want: 'valid' },
    { name: 'decode-batch-duplicate', bytes: patch(batch, HEADER_LEN + 66, ...new Uint8Array(48).fill(1)), want: E_DECODE },
    { name: 'decode-batch-count', bytes: patch(batch, HEADER_LEN, ...u16(33)), want: E_DECODE },
    { name: 'transfer-reveal', bytes: revealTx, want: 'valid' },
    { name: 'policy-rotate', bytes: rotateTx, want: 'valid' },
    { name: 'validator-create', bytes: createTx, want: 'valid' },
    { name: 'validator-bond', bytes: bondTx, want: 'valid' },
    { name: 'validator-unbond', bytes: unbondTx, want: 'valid' },
    { name: 'validator-rotate-key', bytes: rotateKeyTx, want: 'valid' },
  ];
  if (t2Tx !== undefined) {
    // Valid only where the profile's registry knows QC-SUITE-T2; elsewhere the witness suite is unknown.
    cases.push({ name: 'transfer-suite-t2', bytes: t2Tx, want: registry.get(QC_SUITE_T2.id) === undefined ? E_DECODE : 'valid' });
  }
  cases.push(
    // Step 1: size (the limit is inclusive; the transfer limit is lower than the general one).
    { name: 'size-transfer-over-limit', bytes: padTo(transferTx, LIMIT_TRANSFER + 1), want: decode('E_SIZE', 1) },
    { name: 'size-transfer-at-limit-trailing-bytes', bytes: padTo(transferTx, LIMIT_TRANSFER), want: E_DECODE },
    { name: 'size-other-over-limit', bytes: padTo(bondTx, LIMIT_OTHER + 1), want: decode('E_SIZE', 1) },
    { name: 'size-other-at-limit-trailing-bytes', bytes: padTo(bondTx, LIMIT_OTHER), want: E_DECODE },
    { name: 'size-unknown-type-over-limit', bytes: unknownTypeTx(30000), want: decode('E_SIZE', 1) },
    // Step 2: structure.
    { name: 'decode-empty-input', bytes: new Uint8Array(0), want: E_DECODE },
    { name: 'decode-shorter-than-header', bytes: transferTx.slice(0, 100), want: E_DECODE },
    { name: 'decode-header-minus-one-byte', bytes: transferTx.slice(0, HEADER_LEN - 1), want: E_DECODE },
    { name: 'decode-header-only', bytes: transferTx.slice(0, HEADER_LEN), want: E_DECODE },
    { name: 'decode-truncated-body', bytes: transferTx.slice(0, HEADER_LEN + 30), want: E_DECODE },
    { name: 'decode-truncated-witness-one-byte', bytes: transferTx.slice(0, transferTx.length - 1), want: E_DECODE },
    { name: 'decode-truncated-witness-middle', bytes: transferTx.slice(0, wStart + 1000), want: E_DECODE },
    { name: 'decode-trailing-byte', bytes: concat(transferTx, Uint8Array.of(0)), want: E_DECODE },
    { name: 'decode-trailing-byte-after-reveal', bytes: concat(revealTx, Uint8Array.of(0)), want: E_DECODE },
    { name: 'decode-body-len-larger', bytes: patch(transferTx, OFF.bodyLen, ...u32(65)), want: E_DECODE },
    { name: 'decode-body-len-smaller', bytes: patch(transferTx, OFF.bodyLen, ...u32(63)), want: E_DECODE },
    { name: 'decode-body-len-zero', bytes: patch(transferTx, OFF.bodyLen, ...u32(0)), want: E_DECODE },
    { name: 'decode-body-len-huge', bytes: patch(transferTx, OFF.bodyLen, ...u32(0xffffffff)), want: E_DECODE },
    {
      name: 'decode-rotate-body-len-smaller',
      bytes: patch(rotateTx, OFF.bodyLen, ...u32(witnessStart(rotateTx) - HEADER_LEN - 1)),
      want: E_DECODE,
    },
    { name: 'decode-reveal-flag-2', bytes: patch(transferTx, flagAt, 2), want: E_DECODE },
    { name: 'decode-reveal-flag-255', bytes: patch(transferTx, flagAt, 255), want: E_DECODE },
    { name: 'decode-reveal-flag-1-without-policy', bytes: patch(transferTx, flagAt, 1), want: E_DECODE },
    { name: 'decode-witness-suite-unknown', bytes: patch(transferTx, wStart, ...u16(0x7777)), want: E_DECODE },
    { name: 'decode-reveal-policy-suite-unknown', bytes: patch(revealTx, revealPolicyAt, ...u16(0x7777)), want: E_DECODE },
    { name: 'decode-rotate-new-policy-suite-unknown', bytes: patch(rotateTx, HEADER_LEN, ...u16(0x7777)), want: E_DECODE },
    // Step 3: magic, format version, chain id.
    { name: 'chain-wrong-magic', bytes: patch(transferTx, 0, 0x58), want: E_CHAIN },
    { name: 'chain-wrong-format-version', bytes: patch(transferTx, OFF.version, ...u16(2)), want: E_CHAIN },
    { name: 'chain-wrong-chain-id', bytes: patch(transferTx, OFF.chain, transferTx[OFF.chain]! ^ 0xff), want: E_CHAIN },
    { name: 'chain-wrong-magic-unknown-type', bytes: patch(unknownTypeTx(10), 0, 0x58), want: E_CHAIN },
    // Step 4: type (a well-formed envelope of an unknown type; the transfer limit does not apply to it).
    { name: 'type-unknown-small-body', bytes: unknownTypeTx(10), want: decode('E_TYPE', 4) },
    { name: 'type-unknown-body-over-transfer-limit', bytes: unknownTypeTx(20000), want: decode('E_TYPE', 4) },
  );

  return cases.map((c): Vector => {
    const got = coreVerdict(c.bytes, registry, chainId);
    const ok = c.want === 'valid' ? got.ok : !got.ok && got.code === c.want.code && got.step === c.want.step;
    if (!ok) throw new Error(`vector ${profile}/${c.name}: core gave ${JSON.stringify(got)}, wanted ${JSON.stringify(c.want)}`);
    return { name: c.name, profile, hex: hex(c.bytes), expect: got };
  });
}
