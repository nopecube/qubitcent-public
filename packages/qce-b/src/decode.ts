// A second QCE-1 decoder, written from design section 8 and independent of the core package.
// One pass over a DataView; the body layouts are a table; suite lengths come from the caller.
import { sha3_384 } from '@noble/hashes/sha3.js';

/** Byte lengths of one suite, as the caller's table gives them (both include the 2-byte suite id). */
export interface SuiteLengths {
  policyLen: number;
  sigPackageLen: number;
}

export interface DecodeOptions {
  /** When given, the header's chain_id must equal it (step 3); when absent, that one comparison is skipped. */
  chainId?: Uint8Array;
  suites: ReadonlyMap<number, SuiteLengths>;
}

interface MessageFieldsB {
  txType: number;
  typeName: string;
  chainIdHex: string;
  accountIdHex: string;
  policyEpoch: number;
  policyHashHex: string;
  sequence: string;
  expiryHeight: string;
  maxFee: string;
  /** Byte fields up to 64 bytes are hex; longer ones are "<length>:<sha3-384 hex>"; integers are decimal strings. */
  body: Record<string, string>;
  txIdHex: string;
}

export interface FieldsB extends MessageFieldsB {
  suiteId: number;
  reveal: boolean;
  size: number;
}

export type DecodeResultB =
  | { ok: true; fields: FieldsB }
  | { ok: false; code: 'E_SIZE' | 'E_DECODE' | 'E_CHAIN' | 'E_TYPE'; step: 1 | 2 | 3 | 4 };

// Wire layout of M (design section 8): offsets of the fixed 192-byte part.
const MAGIC = [0x51, 0x43, 0x54, 0x31]; // "QCT1"
const FORMAT_VERSION = 1;
const HEADER_LEN = 192;
const AT = { version: 4, chain: 6, type: 54, account: 56, epoch: 104, policyHash: 108, sequence: 156, expiry: 164, maxFee: 172, bodyLen: 188 } as const;
const HASH_LEN = 48;
const LIMIT_TRANSFER = 24576;
const LIMIT_OTHER = 49152;
const TRANSFER_BATCH = 0x0003;
const INLINE_MAX = 64;

const CONS_KEY_LEN = 2000;
/** Consensus-key PoP signatures are sized like QC-SUITE-1 signatures. */
const CONS_SUITE_ID = 1;
const U128_LEN = 16;

const TAG_TXID = 'qubitcent/txid/1';
const TAG_WTXID = 'qubitcent/wtxid/1';

type Kind = 'bytes' | 'u16' | 'u128';
interface Segment {
  key: string;
  len: number;
  kind: Kind;
}
/** Splits a body into named segments; null when the layout cannot be known (unknown suite). */
type Layout = (body: DataView, suites: ReadonlyMap<number, SuiteLengths>) => Segment[] | null;

const bytesSeg = (key: string, len: number): Segment => ({ key, len, kind: 'bytes' });
const u128Seg = (key: string): Segment => ({ key, len: U128_LEN, kind: 'u128' });

/** The signature part of a suite's package (the package starts with the suite id). */
const sigsLen = (s: SuiteLengths): number => s.sigPackageLen - 2;

const consLayout = (tail: Segment[]): Layout => (_body, suites) => {
  const cons = suites.get(CONS_SUITE_ID);
  if (cons === undefined) return null;
  return [bytesSeg('consKey', CONS_KEY_LEN), bytesSeg('popSigs', sigsLen(cons)), ...tail];
};

// The count is part of the signed body. Bound it before allocating segments.
const batchLayout: Layout = (body) => {
  if (body.byteLength < 2) return null;
  const count = body.getUint16(0);
  if (count < 2 || count > 32 || body.byteLength !== 2 + count * (HASH_LEN + U128_LEN)) return null;
  const segments: Segment[] = [{ key: 'count', len: 2, kind: 'u16' }];
  for (let i = 0; i < count; i++) segments.push(bytesSeg('recipient' + i, HASH_LEN), u128Seg('amount' + i));
  return segments;
};

const TYPES: ReadonlyMap<number, { name: string; layout: Layout }> = new Map([
  [0x0001, { name: 'TRANSFER', layout: () => [bytesSeg('recipient', HASH_LEN), u128Seg('amount')] }],
  [
    0x0002,
    {
      name: 'POLICY_ROTATE',
      layout: (body, suites) => {
        if (body.byteLength < 2) return null;
        const next = suites.get(body.getUint16(0));
        if (next === undefined) return null;
        return [bytesSeg('newPolicy', next.policyLen), bytesSeg('popSigs', sigsLen(next))];
      },
    },
  ],
  [TRANSFER_BATCH, { name: 'TRANSFER_BATCH', layout: batchLayout }],
  [0x0010, { name: 'VALIDATOR_CREATE', layout: consLayout([u128Seg('selfBond')]) }],
  [0x0011, { name: 'VALIDATOR_BOND', layout: () => [u128Seg('amount')] }],
  [0x0012, { name: 'VALIDATOR_UNBOND', layout: () => [u128Seg('amount')] }],
  [0x0013, { name: 'VALIDATOR_ROTATE_KEY', layout: consLayout([]) }],
]);

const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u128 = (v: DataView, at: number): bigint => (v.getBigUint64(at) << 64n) | v.getBigUint64(at + 8);

const taggedDigest = (tag: string, ...parts: Uint8Array[]): string => {
  const prefix = ascii(tag);
  const all = new Uint8Array(prefix.length + parts.reduce((n, p) => n + p.length, 0));
  all.set(prefix);
  let off = prefix.length;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  return toHex(sha3_384(all));
};

const renderBytes = (b: Uint8Array): string => (b.length <= INLINE_MAX ? toHex(b) : `${b.length}:${toHex(sha3_384(b))}`);

/** Renders the body's segments; null when they do not add up to the body length exactly. */
const renderBody = (body: Uint8Array, segs: Segment[]): Record<string, string> | null => {
  if (segs.reduce((n, s) => n + s.len, 0) !== body.length) return null;
  const out: Record<string, string> = {};
  let at = 0;
  for (const s of segs) {
    if (s.kind === 'u128') out[s.key] = u128(view(body), at).toString();
    else if (s.kind === 'u16') out[s.key] = view(body).getUint16(at).toString();
    else out[s.key] = renderBytes(body.subarray(at, at + s.len));
    at += s.len;
  }
  return out;
};

interface ParsedMessage {
  txType: number;
  bodyLen: number;
  body: Record<string, string>;
}

interface Parsed extends ParsedMessage {
  suiteId: number;
  reveal: boolean;
}

/** The structure of the signed message M, independent of the witness. */
function parseMessage(bytes: Uint8Array, v: DataView, suites: ReadonlyMap<number, SuiteLengths>): ParsedMessage | null {
  if (bytes.length < HEADER_LEN) return null;
  const bodyLen = v.getUint32(AT.bodyLen);
  if (bodyLen > bytes.length - HEADER_LEN) return null;
  const bodyBytes = bytes.subarray(HEADER_LEN, HEADER_LEN + bodyLen);
  const txType = v.getUint16(AT.type);
  const entry = TYPES.get(txType);
  let body: Record<string, string> | null;
  if (entry === undefined) body = { raw: renderBytes(bodyBytes) }; // opaque until step 4
  else {
    const segs = entry.layout(view(bodyBytes), suites);
    body = segs === null ? null : renderBody(bodyBytes, segs);
    if (body !== null && txType === TRANSFER_BATCH) {
      // Fixed-width lowercase hex has the same ordering as the raw account bytes.
      for (let i = 1; i < Number(body.count); i++) {
        if (body['recipient' + i] <= body['recipient' + (i - 1)]) return null;
      }
    }
  }
  return body === null ? null : { txType, bodyLen, body };
}

/** Step 2: the whole structure, or null when anything is short, long, out of range or of unknown suite. */
function parse(bytes: Uint8Array, v: DataView, suites: ReadonlyMap<number, SuiteLengths>): Parsed | null {
  const parsed = parseMessage(bytes, v, suites);
  if (parsed === null) return null;
  // W = suite_id || sigs (sigPackageLen bytes in all) || reveal_flag [|| enc(P0)]
  let at = HEADER_LEN + parsed.bodyLen;
  if (bytes.length - at < 2) return null;
  const suiteId = v.getUint16(at);
  const suite = suites.get(suiteId);
  if (suite === undefined) return null;
  at += suite.sigPackageLen;
  if (at >= bytes.length) return null;
  const flag = bytes[at]!;
  at += 1;
  if (flag === 0) return at === bytes.length ? { ...parsed, suiteId, reveal: false } : null;
  if (flag !== 1 || bytes.length - at < 2) return null;
  const revealed = suites.get(v.getUint16(at));
  if (revealed === undefined) return null;
  return at + revealed.policyLen === bytes.length ? { ...parsed, suiteId, reveal: true } : null;
}

function exceedsSizeLimit(bytes: Uint8Array, v: DataView): boolean {
  const peeked = bytes.length >= AT.type + 2 ? v.getUint16(AT.type) : -1;
  return bytes.length > (peeked === 0x0001 || peeked === TRANSFER_BATCH ? LIMIT_TRANSFER : LIMIT_OTHER);
}

const validHeader = (bytes: Uint8Array, v: DataView): boolean =>
  MAGIC.every((x, i) => bytes[i] === x) && v.getUint16(AT.version) === FORMAT_VERSION;

function messageFields(bytes: Uint8Array, v: DataView, parsed: ParsedMessage, typeName: string, chainIdHex: string): MessageFieldsB {
  return {
    txType: parsed.txType,
    typeName,
    chainIdHex,
    accountIdHex: toHex(bytes.subarray(AT.account, AT.account + HASH_LEN)),
    policyEpoch: v.getUint32(AT.epoch),
    policyHashHex: toHex(bytes.subarray(AT.policyHash, AT.policyHash + HASH_LEN)),
    sequence: v.getBigUint64(AT.sequence).toString(),
    expiryHeight: v.getBigUint64(AT.expiry).toString(),
    maxFee: u128(v, AT.maxFee).toString(),
    body: parsed.body,
    txIdHex: taggedDigest(TAG_TXID, bytes.subarray(0, HEADER_LEN + parsed.bodyLen)),
  };
}

/** Decodes the signed message M for confirmation. If a witness follows M, it is ignored here. */
export function decodeMessageB(
  bytes: Uint8Array,
  chainIdHex: string,
  suites: ReadonlyMap<number, SuiteLengths>,
): { fields: MessageFieldsB } | { error: 'WRONG_NETWORK' | 'E_SIZE' | 'E_DECODE' | 'E_CHAIN' | 'E_TYPE' } {
  const v = view(bytes);
  if (exceedsSizeLimit(bytes, v)) return { error: 'E_SIZE' };
  const parsed = parseMessage(bytes, v, suites);
  if (parsed === null) return { error: 'E_DECODE' };
  if (!validHeader(bytes, v)) return { error: 'E_CHAIN' };
  const chain = toHex(bytes.subarray(AT.chain, AT.chain + HASH_LEN));
  if (chain !== chainIdHex.toLowerCase()) return { error: 'WRONG_NETWORK' };
  const entry = TYPES.get(parsed.txType);
  if (entry === undefined) return { error: 'E_TYPE' };
  return { fields: messageFields(bytes, v, parsed, entry.name, chain) };
}

/** wtx_id of the whole wire encoding, as hex. */
export const wtxIdHexB = (bytes: Uint8Array): string => taggedDigest(TAG_WTXID, bytes);

/** Validation steps 1-4 (size, structure, magic/version/chain, known type) over the wire encoding M || W. */
export function decodeB(bytes: Uint8Array, opts: DecodeOptions): DecodeResultB {
  const v = view(bytes);
  // 1. The limit depends on tx_type at the fixed position; short input or an unknown type gets the general limit.
  if (exceedsSizeLimit(bytes, v)) return { ok: false, code: 'E_SIZE', step: 1 };
  // 2.
  const parsed = parse(bytes, v, opts.suites);
  if (parsed === null) return { ok: false, code: 'E_DECODE', step: 2 };
  // 3.
  const chain = bytes.subarray(AT.chain, AT.chain + HASH_LEN);
  const chainOk = opts.chainId === undefined || (opts.chainId.length === HASH_LEN && opts.chainId.every((x, i) => x === chain[i]));
  if (!validHeader(bytes, v) || !chainOk) {
    return { ok: false, code: 'E_CHAIN', step: 3 };
  }
  // 4.
  const entry = TYPES.get(parsed.txType);
  if (entry === undefined) return { ok: false, code: 'E_TYPE', step: 4 };
  return {
    ok: true,
    fields: {
      ...messageFields(bytes, v, parsed, entry.name, toHex(chain)),
      suiteId: parsed.suiteId,
      reveal: parsed.reveal,
      size: bytes.length,
    },
  };
}
