import type { Bytes } from './bytes.ts';

export type AddressErrorCode = 'CHECKSUM' | 'HRP' | 'LENGTH' | 'CHARSET' | 'MIXED_CASE';

export class AddressError extends Error {
  code: AddressErrorCode;
  constructor(code: AddressErrorCode, message?: string) {
    super(message ?? `invalid address: ${code}`);
    this.name = 'AddressError';
    this.code = code;
  }
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M_CONST = 0x2bc830a3;
const MAX_LENGTH = 90;
const CHECKSUM_LENGTH = 6;
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

/** Encodes 5-bit `data` under `hrp` as a lowercase bech32m string. */
export function bech32mEncode(hrp: string, data5: ArrayLike<number>): string {
  if (hrp.length === 0) throw new RangeError('empty HRP');
  for (let i = 0; i < hrp.length; i++) {
    const c = hrp.charCodeAt(i);
    if (c < 33 || c > 126) throw new RangeError('HRP character out of range');
  }
  const h = hrp.toLowerCase();
  const data = Array.from(data5);
  for (const v of data) if (!Number.isInteger(v) || v < 0 || v > 31) throw new RangeError('data value out of 5-bit range');
  if (h.length + 1 + data.length + CHECKSUM_LENGTH > MAX_LENGTH) throw new RangeError('string longer than 90 characters');
  const mod = polymod([...hrpExpand(h), ...data, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
  let out = h + '1';
  for (const v of data) out += CHARSET[v];
  for (let i = 0; i < CHECKSUM_LENGTH; i++) out += CHARSET[(mod >>> (5 * (5 - i))) & 31];
  return out;
}

/** Decodes a bech32m string (BIP-350 rules); returns the lowercase HRP and the 5-bit data without checksum. */
export function bech32mDecode(str: string): { hrp: string; data: number[] } {
  if (str.length > MAX_LENGTH) throw new AddressError('LENGTH', 'longer than 90 characters');
  if (/[a-z]/.test(str) && /[A-Z]/.test(str)) throw new AddressError('MIXED_CASE');
  const sep = str.lastIndexOf('1');
  if (sep < 0) throw new AddressError('HRP', 'missing separator');
  if (sep === 0) throw new AddressError('HRP', 'empty HRP');
  // Reject anything outside printable ASCII before case folding: toLowerCase() maps
  // look-alikes such as U+212A (Kelvin sign) onto ASCII letters.
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 33 || c > 126) {
      if (i < sep) throw new AddressError('HRP', 'HRP character out of range');
      throw new AddressError('CHARSET', 'character not allowed');
    }
  }
  const lower = str.toLowerCase();
  if (lower.length - sep - 1 < CHECKSUM_LENGTH) throw new AddressError('LENGTH', 'data part too short');
  const hrp = lower.slice(0, sep);
  const data: number[] = [];
  for (let i = sep + 1; i < lower.length; i++) {
    const v = CHARSET.indexOf(lower[i]!);
    if (v < 0) throw new AddressError('CHARSET', 'character outside the bech32 charset');
    data.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== BECH32M_CONST) throw new AddressError('CHECKSUM');
  return { hrp, data: data.slice(0, data.length - CHECKSUM_LENGTH) };
}

/** Regroups 8-bit bytes into 5-bit words, zero-padding the last word. */
export function toWords(bytes: Bytes): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

/** Regroups 5-bit words into bytes; rejects more than 4 padding bits or non-zero padding. */
export function fromWords(words: ArrayLike<number>): Bytes {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < words.length; i++) {
    acc = (acc << 5) | words[i]!;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 255);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits >= 5) throw new AddressError('LENGTH', 'too many padding bits');
  if (acc !== 0) throw new AddressError('LENGTH', 'non-zero padding bits');
  return Uint8Array.from(out);
}

const ACCOUNT_ID_LENGTH = 48;

export function encodeAddress(hrp: 'tqc' | 'qc', accountId: Bytes): string {
  if (hrp !== 'tqc' && hrp !== 'qc') throw new RangeError('HRP must be tqc or qc');
  if (accountId.length !== ACCOUNT_ID_LENGTH) throw new RangeError('account id must be 48 bytes');
  return bech32mEncode(hrp, toWords(accountId));
}

export function decodeAddress(addr: string, expectHrp?: string): Bytes {
  const { hrp, data } = bech32mDecode(addr);
  if (hrp !== 'tqc' && hrp !== 'qc') throw new AddressError('HRP', `unknown HRP ${hrp}`);
  if (expectHrp !== undefined && hrp !== expectHrp) throw new AddressError('HRP', `expected HRP ${expectHrp}, got ${hrp}`);
  const bytes = fromWords(data);
  if (bytes.length !== ACCOUNT_ID_LENGTH) throw new AddressError('LENGTH', 'payload is not 48 bytes');
  return bytes;
}
