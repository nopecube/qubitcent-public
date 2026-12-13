import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromHex, hex } from '../src/bytes.ts';
import {
  AddressError,
  bech32mDecode,
  bech32mEncode,
  toWords,
  decodeAddress,
  encodeAddress,
} from '../src/bech32m.ts';

// BIP-350 vectors (controller-verified with an independent implementation).
const VALID = [
  'A1LQFN3A',
  'a1lqfn3a',
  'an83characterlonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11sg7hg6',
  'abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx',
  '11llllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllludsr8',
  'split1checkupstagehandshakeupstreamerranterredcaperredlc445v',
  '?1v759aa',
];
const INVALID: [string, string][] = [
  ['\x201xj0phk', 'HRP'], // U+0020 in HRP
  ['\x7f1g6xzxy', 'HRP'], // U+007F in HRP
  ['\x801vctc34', 'HRP'], // U+0080 in HRP
  ['an84characterslonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11d6pts4', 'LENGTH'],
  ['qyrz8wqd2c9m', 'HRP'], // no separator
  ['1qyrz8wqd2c9m', 'HRP'], // empty HRP
  ['y1b0jsk6g', 'CHARSET'],
  ['lt1igcx5c0', 'CHARSET'],
  ['in1muywd', 'LENGTH'], // too short checksum
  ['mm1crxm3i', 'CHARSET'],
  ['au1s5cgom', 'CHARSET'],
  ['M1VUXWEZ', 'CHECKSUM'], // checksum computed with uppercase HRP
  ['16plkw9', 'HRP'],
  ['1p2gdwpf', 'HRP'],
  ['a12uel5l', 'CHECKSUM'], // valid bech32 (BIP-173), not bech32m
];

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof AddressError, `expected AddressError, got ${String(e)}`);
    return e.code;
  }
  assert.fail('expected a throw');
}

test('BIP-350 valid bech32m strings decode', () => {
  for (const s of VALID) {
    const { hrp } = bech32mDecode(s);
    assert.equal(hrp, s.slice(0, s.lastIndexOf('1')).toLowerCase());
  }
});

test('BIP-350 invalid strings are rejected with the precise code', () => {
  for (const [s, code] of INVALID) assert.equal(codeOf(() => bech32mDecode(s)), code, JSON.stringify(s));
});

test('mixed case is rejected', () => {
  assert.equal(codeOf(() => bech32mDecode('A1lqfn3a')), 'MIXED_CASE');
});

const ID = fromHex('00'.repeat(47) + '01');

test('tqc address is 87 chars, qc is 86', () => {
  assert.equal(encodeAddress('tqc', ID).length, 87);
  assert.equal(encodeAddress('qc', ID).length, 86);
  assert.ok(encodeAddress('tqc', ID).startsWith('tqc1'));
});

test('round trip over random ids', () => {
  for (const hrp of ['tqc', 'qc'] as const) {
    for (let i = 0; i < 20; i++) {
      const id = crypto.getRandomValues(new Uint8Array(48));
      const addr = encodeAddress(hrp, id);
      assert.equal(hex(decodeAddress(addr)), hex(id));
      assert.equal(hex(decodeAddress(addr, hrp)), hex(id));
    }
  }
});

test('uppercase address decodes; encode is lowercase', () => {
  const addr = encodeAddress('tqc', ID);
  assert.equal(addr, addr.toLowerCase());
  assert.equal(hex(decodeAddress(addr.toUpperCase())), hex(ID));
});

test('encodeAddress rejects bad input', () => {
  assert.throws(() => encodeAddress('tqc', new Uint8Array(47)), RangeError);
  assert.throws(() => encodeAddress('tqc', new Uint8Array(49)), RangeError);
  assert.throws(() => encodeAddress('btc' as 'tqc', ID), RangeError);
});

test('single character typo is caught', () => {
  const addr = encodeAddress('tqc', crypto.getRandomValues(new Uint8Array(48)));
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const sep = addr.lastIndexOf('1');
  for (let i = 0; i < addr.length; i++) {
    if (i === sep) continue;
    for (const c of CHARSET) {
      if (c === addr[i]) continue;
      const bad = addr.slice(0, i) + c + addr.slice(i + 1);
      assert.equal(codeOf(() => decodeAddress(bad)), 'CHECKSUM', `pos ${i} -> ${c}`);
    }
  }
});

test('adjacent swap is caught', () => {
  const addr = encodeAddress('tqc', ID);
  let tested = 0;
  for (let i = 4; i < addr.length - 1; i++) {
    if (addr[i] === addr[i + 1]) continue;
    const bad = addr.slice(0, i) + addr[i + 1] + addr[i] + addr.slice(i + 2);
    assert.equal(codeOf(() => decodeAddress(bad)), 'CHECKSUM', `swap ${i}`);
    tested++;
  }
  assert.ok(tested > 0);
});

test('wrong hrp rejected when expected', () => {
  const qc = encodeAddress('qc', ID);
  assert.equal(codeOf(() => decodeAddress(qc, 'tqc')), 'HRP');
  assert.equal(hex(decodeAddress(qc, 'qc')), hex(ID));
});

test('unknown hrp is rejected', () => {
  // valid bech32m strings that are not valid addresses
  assert.equal(codeOf(() => decodeAddress('a1lqfn3a')), 'HRP');
  assert.equal(codeOf(() => decodeAddress('abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx')), 'HRP');
});

test('wrong payload length and bad padding are rejected', () => {
  assert.equal(codeOf(() => decodeAddress(bech32mEncode('tqc', toWords(new Uint8Array(47))))), 'LENGTH');
  assert.equal(codeOf(() => decodeAddress(bech32mEncode('tqc', toWords(new Uint8Array(49))))), 'LENGTH');
  const w = toWords(ID);
  assert.equal(codeOf(() => decodeAddress(bech32mEncode('tqc', [...w.slice(0, -1), w[w.length - 1]! | 1]))), 'LENGTH'); // non-zero padding
  assert.equal(codeOf(() => decodeAddress(bech32mEncode('tqc', [...w, 0]))), 'LENGTH'); // >4 padding bits
});

function addressWithK(): string {
  for (let i = 0; i < 1000; i++) {
    const a = encodeAddress('tqc', crypto.getRandomValues(new Uint8Array(48)));
    if (a.slice(4).includes('k')) return a;
  }
  throw new Error('no address with k found');
}

test('case-folding look-alikes never decode (Kelvin sign)', () => {
  const addr = addressWithK();
  const upper = addr.toUpperCase();
  assert.equal(hex(decodeAddress(upper)), hex(decodeAddress(addr)));
  const kelvinUpper = upper.slice(0, 4) + upper.slice(4).replace('K', '\u212a');
  assert.notEqual(kelvinUpper, upper);
  assert.equal(codeOf(() => decodeAddress(kelvinUpper)), 'CHARSET');
  const kelvinLower = addr.slice(0, 4) + addr.slice(4).replace('k', '\u212a');
  assert.notEqual(kelvinLower, addr);
  assert.equal(codeOf(() => decodeAddress(kelvinLower)), 'CHARSET');
});

test('other non-ASCII look-alikes are rejected', () => {
  const addr = encodeAddress('tqc', ID);
  const upper = addr.toUpperCase();
  // data part: dotless i (uppercases to I), long s (uppercases to S), fullwidth q
  for (const ch of ['\u0131', '\u017f', '\uff51', '\uff31']) {
    const bad = addr.slice(0, 4) + ch + addr.slice(5);
    assert.equal(codeOf(() => decodeAddress(bad)), 'CHARSET', ch);
    assert.equal(codeOf(() => bech32mDecode(bad)), 'CHARSET', ch);
  }
  // HRP part
  assert.equal(codeOf(() => decodeAddress('\uff31' + addr.slice(1))), 'HRP');
  assert.equal(codeOf(() => decodeAddress('\uff51' + addr.slice(1))), 'HRP');
  assert.equal(codeOf(() => decodeAddress(upper.replace('T', '\u0131'))), 'HRP');
  assert.equal(codeOf(() => decodeAddress('T\u212aC' + upper.slice(3))), 'HRP');
});
