import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ascii, concat, concatAll, equal, fromHex, hex, Reader, Writer } from '../src/bytes.ts';
import { ERROR_CODES, TAG, CTX, TX_TYPE } from '../src/constants.ts';
import { U64_MAX, U128_MAX } from '../src/bytes.ts';
import { DecodeError, QcError } from '../src/errors.ts';

test('u128 big-endian', () => assert.equal(hex(new Writer().u128(1n).finish()), '00'.repeat(15) + '01'));
test('u64 max', () => assert.equal(hex(new Writer().u64(U64_MAX).finish()), 'ff'.repeat(8)));
test('u128 overflow throws', () => assert.throws(() => new Writer().u128(U128_MAX + 1n), RangeError));
test('reader rejects trailing bytes', () => {
  const r = new Reader(new Uint8Array(3));
  r.u16();
  assert.throws(() => r.end(), DecodeError);
});
test('reader rejects short read', () => assert.throws(() => new Reader(new Uint8Array(3)).u32(), DecodeError));
test('error codes are in validation order', () =>
  assert.deepEqual(ERROR_CODES.slice(0, 4), ['E_SIZE', 'E_DECODE', 'E_CHAIN', 'E_TYPE']));

test('error codes: 16 codes, last is E_POP', () => {
  assert.equal(ERROR_CODES.length, 16);
  assert.equal(ERROR_CODES[15], 'E_POP');
});

test('writer range errors', () => {
  assert.throws(() => new Writer().u8(-1), RangeError);
  assert.throws(() => new Writer().u8(256), RangeError);
  assert.throws(() => new Writer().u16(65536), RangeError);
  assert.throws(() => new Writer().u32(2 ** 32), RangeError);
  assert.throws(() => new Writer().u32(1.5), RangeError);
  assert.throws(() => new Writer().u64(-1n), RangeError);
  assert.throws(() => new Writer().u64(U64_MAX + 1n), RangeError);
  assert.throws(() => new Writer().u128(-1n), RangeError);
  assert.equal(hex(new Writer().u128(U128_MAX).finish()), 'ff'.repeat(16));
});

test('writer fixed enforces length; bytes has no prefix', () => {
  assert.throws(() => new Writer().fixed(new Uint8Array(3), 4), RangeError);
  assert.equal(hex(new Writer().bytes(Uint8Array.of(1, 2)).fixed(Uint8Array.of(3), 1).finish()), '010203');
});

test('reader round-trips every width', () => {
  const b = new Writer().u8(0xab).u16(0x1234).u32(0xdeadbeef).u64(U64_MAX - 1n).u128(U128_MAX - 7n)
    .fixed(Uint8Array.of(9, 8, 7), 3).finish();
  const r = new Reader(b);
  assert.equal(r.u8(), 0xab);
  assert.equal(r.u16(), 0x1234);
  assert.equal(r.u32(), 0xdeadbeef);
  assert.equal(r.u64(), U64_MAX - 1n);
  assert.equal(r.u128(), U128_MAX - 7n);
  assert.deepEqual(r.fixed(3), Uint8Array.of(9, 8, 7));
  assert.equal(r.remaining(), 0);
  assert.equal(r.offset, b.length);
  r.end();
});

test('reader rest consumes everything; fixed short read throws', () => {
  const r = new Reader(Uint8Array.of(1, 2, 3, 4));
  r.u8();
  assert.throws(() => r.fixed(4), DecodeError);
  assert.deepEqual(r.rest(), Uint8Array.of(2, 3, 4));
  assert.equal(r.remaining(), 0);
});

test('hex helpers', () => {
  assert.equal(hex(Uint8Array.of(0, 255, 16)), '00ff10');
  assert.deepEqual(fromHex('00FF10'), Uint8Array.of(0, 255, 16));
  assert.throws(() => fromHex('abc'));
  assert.throws(() => fromHex('zz'));
  assert.throws(() => fromHex('0x00'));
});

test('concat, equal, ascii', () => {
  assert.deepEqual(concat(Uint8Array.of(1), Uint8Array.of(), Uint8Array.of(2, 3)), Uint8Array.of(1, 2, 3));
  assert.ok(equal(Uint8Array.of(1, 2), Uint8Array.of(1, 2)));
  assert.ok(!equal(Uint8Array.of(1, 2), Uint8Array.of(1, 3)));
  assert.ok(!equal(Uint8Array.of(1), Uint8Array.of(1, 2)));
  assert.deepEqual(ascii('QCT1'), Uint8Array.of(0x51, 0x43, 0x54, 0x31));
});

test('QcError carries code and step', () => {
  const e = new QcError('E_DECODE', 2);
  assert.equal(e.code, 'E_DECODE');
  assert.equal(e.step, 2);
  assert.ok(e instanceof Error);
});

test('constants', () => {
  assert.equal(TX_TYPE.VALIDATOR_ROTATE_KEY, 0x0013);
  assert.equal(CTX.tx, 'qubitcent/tx/1');
  assert.equal(TAG.conskey, 'qubitcent/conskey/1');
});

test('concatAll joins any number of parts without growing the stack', () => {
  assert.equal(concatAll([]).length, 0);
  assert.equal(hex(concatAll([Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3)])), '010203');
  assert.equal(hex(concat(Uint8Array.of(1), Uint8Array.of(2))), '0102');
  const many = Array.from({ length: 300_000 }, () => Uint8Array.of(7));
  const out = concatAll(many);
  assert.equal(out.length, 300_000);
  assert.ok(out.every((x) => x === 7));
  const w = new Writer();
  for (let i = 0; i < 300_000; i++) w.u8(1);
  assert.equal(w.finish().length, 300_000);
});
