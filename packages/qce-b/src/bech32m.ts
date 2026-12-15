// An independent bech32m (BIP-350) encoder: written from the BIP, not from the core package.
const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const CONST = 0x2bc830a3;
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

const polymod = (values: readonly number[]): number => {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    GENERATORS.forEach((g, i) => {
      if ((top >>> i) & 1) chk ^= g;
    });
  }
  return chk >>> 0;
};

/** BIP-173/350: one to 83 characters, each US-ASCII 33..126. Only then is char code = byte. */
const checkHrp = (hrp: string): void => {
  if (hrp.length === 0 || hrp.length > 83 || hrp !== hrp.toLowerCase()) throw new RangeError('hrp must be 1 to 83 lowercase characters');
  for (let i = 0; i < hrp.length; i++) {
    const c = hrp.charCodeAt(i);
    if (c < 33 || c > 126) throw new RangeError('hrp character outside US-ASCII 33..126');
  }
};

const expandHrp = (hrp: string): number[] => {
  const high: number[] = [];
  const low: number[] = [];
  for (let i = 0; i < hrp.length; i++) {
    high.push(hrp.charCodeAt(i) >>> 5);
    low.push(hrp.charCodeAt(i) & 31);
  }
  return [...high, 0, ...low];
};

/** Encodes 5-bit words under a lowercase human-readable part. */
export function bech32mEncode(hrp: string, words: readonly number[]): string {
  checkHrp(hrp);
  for (const w of words) if (!Number.isInteger(w) || w < 0 || w > 31) throw new RangeError('word out of range');
  const mod = polymod([...expandHrp(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ CONST;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => ALPHABET[w]).join('')}`;
}

/** Regroups bytes into 5-bit words, zero-padding the last word. */
const toFiveBit = (bytes: Uint8Array): number[] => {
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
};

/** An address: bech32m over the 48-byte account id. */
export function encodeAddressB(hrp: string, accountId: Uint8Array): string {
  if (accountId.length !== 48) throw new RangeError('account id must be 48 bytes');
  return bech32mEncode(hrp, toFiveBit(accountId));
}
