import { U128_MAX, U64_MAX } from './bytes.ts';
import { MAX_BATCH_OUTPUTS, MAX_OTHER_BYTES, MAX_TRANSFER_BYTES } from './constants.ts';
import { QC_SUITE_1, QC_SUITE_T2 } from './crypto/suites.ts';

/** Consensus parameters. Mempool limits are node configuration, not chain parameters, and never enter chain_id. */
export interface ChainParams {
  /** Present only in a new devnet or testnet genesis. Omit to preserve the original chain id. */
  batchTransfers?: 1;
  basePrice: bigint;
  wBase: bigint;
  wByte: bigint;
  wNew: bigint;
  wWrite: bigint;
  maxBlockBytes: number;
  expiryMaxAhead: bigint;
  unbondingMs: bigint;
  evidenceMaxAgeMs: bigint;
  trustPeriodMs: bigint;
  slashDoubleSignBps: bigint;
  downtimeWindow: number;
  downtimeMinSignedBps: number;
  downtimeJailMs: bigint;
  minSelfBond: bigint;
  maxValidators: number;
  powerReduction: bigint;
}

/** JSON form of ChainParams: bigint fields are decimal strings, number fields stay numbers. */
export type ParamsJson = { [K in keyof ChainParams]: ChainParams[K] extends bigint ? string : number };

const DAY_MS = 86_400_000n;

export const DEFAULT_PARAMS: ChainParams = {
  basePrice: 1n,
  wBase: 10000n,
  wByte: 10n,
  wNew: 500000n,
  wWrite: 50000n,
  maxBlockBytes: 4194304,
  expiryMaxAhead: 14400n,
  unbondingMs: 21n * DAY_MS,
  evidenceMaxAgeMs: 21n * DAY_MS,
  trustPeriodMs: 14n * DAY_MS,
  slashDoubleSignBps: 500n,
  downtimeWindow: 100,
  downtimeMinSignedBps: 5000,
  downtimeJailMs: 600_000n,
  minSelfBond: 10_000n * 100_000_000n,
  maxValidators: 100,
  powerReduction: 100_000_000n,
};

const BIGINT_KEYS = [
  'basePrice',
  'wBase',
  'wByte',
  'wNew',
  'wWrite',
  'expiryMaxAhead',
  'unbondingMs',
  'evidenceMaxAgeMs',
  'trustPeriodMs',
  'slashDoubleSignBps',
  'downtimeJailMs',
  'minSelfBond',
  'powerReduction',
] as const;
const NUMBER_KEYS = ['maxBlockBytes', 'downtimeWindow', 'downtimeMinSignedBps', 'maxValidators'] as const;

/** Canonical non-negative decimal integer string (no sign, no leading zeros, no whitespace); anything else throws TypeError. */
export function parseDecimal(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]*)$/.test(v)) throw new TypeError(`${what}: expected a canonical decimal string`);
  return BigInt(v);
}

function copyBatchFlag(src: { batchTransfers?: number }, out: Record<string, unknown>): void {
  if (!Object.hasOwn(src, 'batchTransfers')) return;
  // A non-enumerable property would silently disappear from the chain-id preimage.
  if (src.batchTransfers !== 1 || !Object.prototype.propertyIsEnumerable.call(src, 'batchTransfers')) {
    throw new TypeError('params.batchTransfers: expected 1 or omission');
  }
  out.batchTransfers = 1;
}

export function paramsToJson(p: ChainParams): ParamsJson {
  const out: Record<string, string | number> = {};
  copyBatchFlag(p, out);
  for (const k of BIGINT_KEYS) out[k] = p[k].toString();
  for (const k of NUMBER_KEYS) out[k] = p[k];
  return out as ParamsJson;
}

/** Parses the JSON form and checks that consensus parameters fit their actual uses. */
export function paramsFromJson(j: ParamsJson): ChainParams {
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new TypeError('params: expected an object');
  const known = new Set<string>([...BIGINT_KEYS, ...NUMBER_KEYS, 'batchTransfers']);
  for (const k of Object.keys(j)) if (!known.has(k)) throw new TypeError(`params: unknown key ${k}`);
  const src = j as Record<string, unknown>;
  const out: Record<string, bigint | number> = {};
  copyBatchFlag(j, out);
  for (const k of BIGINT_KEYS) {
    out[k] = parseDecimal(src[k], `params.${k}`);
  }
  for (const k of NUMBER_KEYS) {
    const v = src[k];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new TypeError(`params.${k}: expected a non-negative safe integer`);
    out[k] = v;
  }
  const p = out as unknown as ChainParams;
  if (p.powerReduction === 0n || p.powerReduction > U128_MAX) throw new RangeError('params.powerReduction: expected a positive u128');
  if (p.minSelfBond > U128_MAX) throw new RangeError('params.minSelfBond: exceeds u128');
  if (p.maxBlockBytes === 0 || p.maxBlockBytes > 0xffffffff) throw new RangeError('params.maxBlockBytes: expected a positive u32');
  if (p.maxValidators === 0 || p.maxValidators > 0xffffffff) throw new RangeError('params.maxValidators: expected a positive u32');
  if (p.downtimeWindow === 0 || p.downtimeWindow > 0xffff) throw new RangeError('params.downtimeWindow: expected a positive u16');
  if (p.downtimeMinSignedBps > 10_000) throw new RangeError('params.downtimeMinSignedBps: exceeds 10000 basis points');
  if (p.slashDoubleSignBps > 10_000n) throw new RangeError('params.slashDoubleSignBps: exceeds 10000 basis points');
  if (p.evidenceMaxAgeMs > p.unbondingMs) throw new RangeError('params.evidenceMaxAgeMs: exceeds unbondingMs');
  if (p.trustPeriodMs === 0n || p.trustPeriodMs >= p.unbondingMs) {
    throw new RangeError('params.trustPeriodMs: must be positive and shorter than unbondingMs');
  }
  for (const k of ['expiryMaxAhead', 'unbondingMs', 'downtimeJailMs'] as const) {
    if (p[k] > U64_MAX) throw new RangeError(`params.${k}: exceeds u64`);
  }
  // The result encoding stores weight in u64 and fee in u128. Check both size
  // caps, using the largest verification weight of the enabled v0.1 profiles.
  const verifyWeight = QC_SUITE_T2.verifyWeight > QC_SUITE_1.verifyWeight ? QC_SUITE_T2.verifyWeight : QC_SUITE_1.verifyWeight;
  const outputs = p.batchTransfers === 1 ? BigInt(MAX_BATCH_OUTPUTS) : 1n;
  const transferWeight = p.wBase + p.wByte * BigInt(MAX_TRANSFER_BYTES) + verifyWeight + outputs * p.wNew + (outputs + 1n) * p.wWrite;
  const otherWeight = p.wBase + p.wByte * BigInt(MAX_OTHER_BYTES) + verifyWeight + p.wWrite;
  const maxWeight = transferWeight > otherWeight ? transferWeight : otherWeight;
  if (maxWeight > U64_MAX) throw new RangeError('params: maximum transaction weight exceeds u64');
  if (p.basePrice * maxWeight > U128_MAX) throw new RangeError('params.basePrice: maximum transaction fee exceeds u128');
  return p;
}
