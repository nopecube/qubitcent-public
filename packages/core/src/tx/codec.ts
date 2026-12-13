import { ascii, Reader, Writer } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { FORMAT_VERSION, HEADER_LEN, MAGIC, MAX_OTHER_BYTES, MAX_TRANSFER_BYTES, TAG, TX_TYPE } from '../constants.ts';
import { ALGOS } from '../crypto/algos.ts';
import type { SuiteRegistry } from '../crypto/suites.ts';
import { DecodeError, QcError } from '../errors.ts';
import { taggedHash } from '../hash.ts';
import { encodePolicy, readPolicy } from '../policy.ts';
import { decodeBody, encodeBody, knownSuite } from './bodies.ts';
import type { DecodedTx, TxHeader, Witness } from './types.ts';

export { encodeBody };

const HASH_LEN = 48;
/** Offset of the u16 tx_type inside M (and therefore inside the wire bytes). */
const TX_TYPE_OFFSET = 54;

/** M = fixed header (192 bytes) || body; magic and format_version are always the current constants. */
export function encodeM(header: Omit<TxHeader, 'magic' | 'formatVersion'>, bodyBytes: Bytes): Bytes {
  return new Writer()
    .bytes(ascii(MAGIC))
    .u16(FORMAT_VERSION)
    .fixed(header.chainId, HASH_LEN)
    .u16(header.txType)
    .fixed(header.accountId, HASH_LEN)
    .u32(header.policyEpoch)
    .fixed(header.policyHash, HASH_LEN)
    .u64(header.sequence)
    .u64(header.expiryHeight)
    .u128(header.maxFee)
    .u32(bodyBytes.length)
    .bytes(bodyBytes)
    .finish();
}

/** W = suite_id || sigA || sigB || reveal_flag [|| enc(P0)]. */
export function encodeWitness(w: Witness): Bytes {
  const suite = knownSuite(w.suiteId);
  const out = new Writer()
    .u16(w.suiteId)
    .fixed(w.sigA, ALGOS[suite.algoA].sigLen)
    .fixed(w.sigB, ALGOS[suite.algoB].sigLen);
  if (w.reveal === null) return out.u8(0).finish();
  return out.u8(1).bytes(encodePolicy(w.reveal)).finish();
}

/** The wire encoding: M || W. */
export const encodeTx = (m: Bytes, w: Witness): Bytes => new Writer().bytes(m).bytes(encodeWitness(w)).finish();

const readWitness = (r: Reader, reg: SuiteRegistry): Witness => {
  const suiteId = r.u16();
  const suite = reg.get(suiteId);
  if (suite === undefined) throw new DecodeError(`unknown suite id: ${suiteId}`);
  const sigA = r.fixed(ALGOS[suite.algoA].sigLen);
  const sigB = r.fixed(ALGOS[suite.algoB].sigLen);
  const flag = r.u8();
  if (flag !== 0 && flag !== 1) throw new DecodeError(`invalid reveal_flag: ${flag}`);
  const reveal = flag === 1 ? readPolicy(r, reg) : null;
  r.end();
  return { suiteId, sigA, sigB, reveal };
};

/** Runs a structural decode and turns any DecodeError into E_DECODE at step 2. */
const asDecodeError = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof DecodeError) throw new QcError('E_DECODE', 2, e.message);
    throw e;
  }
};

/** Decodes a witness on its own; unknown suite, bad reveal_flag, short or trailing input is E_DECODE. */
export const decodeWitness = (bytes: Bytes, reg: SuiteRegistry): Witness =>
  asDecodeError(() => readWitness(new Reader(bytes), reg));

/** Structural decode only (validation step 2). Magic, version and chain are checked at step 3. */
export function decodeTx(bytes: Bytes, reg: SuiteRegistry, batchTransfers = true): DecodedTx {
  return asDecodeError(() => {
    const r = new Reader(bytes);
    const header: TxHeader = {
      magic: r.fixed(4),
      formatVersion: r.u16(),
      chainId: r.fixed(HASH_LEN),
      txType: r.u16(),
      accountId: r.fixed(HASH_LEN),
      policyEpoch: r.u32(),
      policyHash: r.fixed(HASH_LEN),
      sequence: r.u64(),
      expiryHeight: r.u64(),
      maxFee: r.u128(),
    };
    const bodyLen = r.u32();
    if (r.offset !== HEADER_LEN) throw new DecodeError('header is not 192 bytes');
    const bodyBytes = r.fixed(bodyLen);
    // On earlier chains 0x0003 was opaque. Preserve the original error order and replay results.
    const body = !batchTransfers && header.txType === TX_TYPE.TRANSFER_BATCH
      ? { type: 'UNKNOWN' as const, raw: bodyBytes }
      : decodeBody(header.txType, bodyBytes, reg);
    const m = bytes.slice(0, r.offset);
    const witness = readWitness(r, reg);
    return { header, body, witness, m, bytes, txId: txIdOf(m), wtxId: wtxIdOf(bytes) };
  });
}

/** tx_type from bytes 54-55 without decoding; null when the input is too short. */
export function peekTxType(bytes: Bytes): number | null {
  if (bytes.length < TX_TYPE_OFFSET + 2) return null;
  return (bytes[TX_TYPE_OFFSET]! << 8) | bytes[TX_TYPE_OFFSET + 1]!;
}

export const maxTxBytes = (type: number | null, batchTransfers = true): number =>
  type === TX_TYPE.TRANSFER || (batchTransfers && type === TX_TYPE.TRANSFER_BATCH) ? MAX_TRANSFER_BYTES : MAX_OTHER_BYTES;

/** tx_id covers M only; the witness does not change it. */
export const txIdOf = (m: Bytes): Bytes => taggedHash(TAG.txid, m);

/** wtx_id covers the whole wire encoding (M || W). */
export const wtxIdOf = (bytes: Bytes): Bytes => taggedHash(TAG.wtxid, bytes);

export function txTypeName(code: number): string {
  for (const [name, value] of Object.entries(TX_TYPE)) if (value === code) return name;
  return 'UNKNOWN';
}
