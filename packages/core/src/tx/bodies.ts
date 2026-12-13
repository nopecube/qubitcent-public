import { equal, Reader, U128_MAX, Writer } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { MAX_BATCH_OUTPUTS, TX_TYPE } from '../constants.ts';
import { ALGOS } from '../crypto/algos.ts';
import { QC_SUITE_1, QC_SUITE_T2 } from '../crypto/suites.ts';
import type { Suite, SuiteRegistry } from '../crypto/suites.ts';
import { DecodeError } from '../errors.ts';
import { encodePolicy, readPolicy } from '../policy.ts';
import type { Policy } from '../policy.ts';

export interface TransferOutput {
  recipient: Bytes;
  amount: bigint;
}

/**
 * The type-specific part of M. The specification's "TxBody" is all of M; here it is only this body
 * (see docs/glossary.md).
 */
export type TxBody =
  | { type: 'TRANSFER'; recipient: Bytes; amount: bigint }
  | { type: 'TRANSFER_BATCH'; outputs: TransferOutput[] }
  | { type: 'POLICY_ROTATE'; newPolicy: Policy; popSigA: Bytes; popSigB: Bytes }
  | { type: 'VALIDATOR_CREATE'; consKey: Bytes; popSigA: Bytes; popSigB: Bytes; selfBond: bigint }
  | { type: 'VALIDATOR_BOND'; amount: bigint }
  | { type: 'VALIDATOR_UNBOND'; amount: bigint }
  | { type: 'VALIDATOR_ROTATE_KEY'; consKey: Bytes; popSigA: Bytes; popSigB: Bytes }
  | { type: 'UNKNOWN'; raw: Bytes };

const HASH_LEN = 48;
const CONS_KEY_LEN = 2000;
const KNOWN_SUITES: readonly Suite[] = [QC_SUITE_1, QC_SUITE_T2];

/** Consensus-key PoP signatures are always QC-SUITE-1 sized. */
const CONS_POP_A = ALGOS[QC_SUITE_1.algoA].sigLen;
const CONS_POP_B = ALGOS[QC_SUITE_1.algoB].sigLen;

/** Both ids have HASH_LEN bytes. Strict order gives each recipient exactly one credit. */
function follows(previous: Bytes, next: Bytes): boolean {
  for (let i = 0; i < HASH_LEN; i++) {
    if (previous[i] !== next[i]) return previous[i]! < next[i]!;
  }
  return false;
}

/** Check the exact order to be signed, without mutating or coalescing user-supplied payments. */
export function checkBatchOutputs(outputs: readonly TransferOutput[], sender?: Bytes): bigint {
  if (!Array.isArray(outputs) || outputs.length < 2 || outputs.length > MAX_BATCH_OUTPUTS) throw new RangeError('invalid batch count');
  let total = 0n;
  let previous: Bytes | undefined;
  for (const { recipient, amount } of outputs) {
    if (!(recipient instanceof Uint8Array) || recipient.length !== HASH_LEN) throw new RangeError('invalid batch recipient length');
    if (previous && !follows(previous, recipient)) throw new RangeError('batch recipients must be strictly increasing');
    if (sender && equal(sender, recipient)) throw new RangeError('batch recipient cannot be sender');
    if (typeof amount !== 'bigint' || amount <= 0n) throw new RangeError('batch amount must be positive');
    total += amount;
    if (total > U128_MAX) throw new RangeError('batch total exceeds u128');
    previous = recipient;
  }
  return total;
}

/** Suite lookup for encoding (decoding goes through the SuiteRegistry). */
export function knownSuite(id: number): Suite {
  const suite = KNOWN_SUITES.find((s) => s.id === id);
  if (suite === undefined) throw new RangeError(`unknown suite id: ${id}`);
  return suite;
}

/** Encodes the type-specific body; wrong field lengths throw RangeError. */
export function encodeBody(body: TxBody): Bytes {
  switch (body.type) {
    case 'TRANSFER':
      return new Writer().fixed(body.recipient, HASH_LEN).u128(body.amount).finish();
    case 'TRANSFER_BATCH': {
      checkBatchOutputs(body.outputs);
      const w = new Writer().u16(body.outputs.length);
      for (const { recipient, amount } of body.outputs) w.fixed(recipient, HASH_LEN).u128(amount);
      return w.finish();
    }
    case 'POLICY_ROTATE': {
      const suite = knownSuite(body.newPolicy.suiteId);
      return new Writer()
        .bytes(encodePolicy(body.newPolicy))
        .fixed(body.popSigA, ALGOS[suite.algoA].sigLen)
        .fixed(body.popSigB, ALGOS[suite.algoB].sigLen)
        .finish();
    }
    case 'VALIDATOR_CREATE':
      return new Writer()
        .fixed(body.consKey, CONS_KEY_LEN)
        .fixed(body.popSigA, CONS_POP_A)
        .fixed(body.popSigB, CONS_POP_B)
        .u128(body.selfBond)
        .finish();
    case 'VALIDATOR_BOND':
    case 'VALIDATOR_UNBOND':
      return new Writer().u128(body.amount).finish();
    case 'VALIDATOR_ROTATE_KEY':
      return new Writer()
        .fixed(body.consKey, CONS_KEY_LEN)
        .fixed(body.popSigA, CONS_POP_A)
        .fixed(body.popSigB, CONS_POP_B)
        .finish();
    case 'UNKNOWN':
      return body.raw;
  }
}

/**
 * Decodes the body of a known type from exactly `bytes` (the size must be exact); an unknown type
 * is returned as opaque bytes. Failures throw DecodeError.
 */
export function decodeBody(txType: number, bytes: Bytes, reg: SuiteRegistry): TxBody {
  const r = new Reader(bytes);
  let body: TxBody;
  switch (txType) {
    case TX_TYPE.TRANSFER:
      body = { type: 'TRANSFER', recipient: r.fixed(HASH_LEN), amount: r.u128() };
      break;
    case TX_TYPE.TRANSFER_BATCH: {
      const count = r.u16();
      if (count < 2 || count > MAX_BATCH_OUTPUTS || r.remaining() !== count * (HASH_LEN + 16)) {
        throw new DecodeError('invalid batch count or length');
      }
      const outputs: TransferOutput[] = [];
      for (let i = 0; i < count; i++) {
        const recipient = r.fixed(HASH_LEN);
        if (i && !follows(outputs[i - 1]!.recipient, recipient)) throw new DecodeError('batch recipients must be strictly increasing');
        outputs.push({ recipient, amount: r.u128() });
      }
      body = { type: 'TRANSFER_BATCH', outputs };
      break;
    }
    case TX_TYPE.POLICY_ROTATE: {
      const newPolicy = readPolicy(r, reg);
      // readPolicy only returns suites present in the registry.
      const suite = reg.get(newPolicy.suiteId)!;
      body = {
        type: 'POLICY_ROTATE',
        newPolicy,
        popSigA: r.fixed(ALGOS[suite.algoA].sigLen),
        popSigB: r.fixed(ALGOS[suite.algoB].sigLen),
      };
      break;
    }
    case TX_TYPE.VALIDATOR_CREATE:
      body = {
        type: 'VALIDATOR_CREATE',
        consKey: r.fixed(CONS_KEY_LEN),
        popSigA: r.fixed(CONS_POP_A),
        popSigB: r.fixed(CONS_POP_B),
        selfBond: r.u128(),
      };
      break;
    case TX_TYPE.VALIDATOR_BOND:
      body = { type: 'VALIDATOR_BOND', amount: r.u128() };
      break;
    case TX_TYPE.VALIDATOR_UNBOND:
      body = { type: 'VALIDATOR_UNBOND', amount: r.u128() };
      break;
    case TX_TYPE.VALIDATOR_ROTATE_KEY:
      body = {
        type: 'VALIDATOR_ROTATE_KEY',
        consKey: r.fixed(CONS_KEY_LEN),
        popSigA: r.fixed(CONS_POP_A),
        popSigB: r.fixed(CONS_POP_B),
      };
      break;
    default:
      return { type: 'UNKNOWN', raw: bytes };
  }
  r.end();
  return body;
}
