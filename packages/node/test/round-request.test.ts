import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DecodeError } from '@qubitcent/core';
import { decodeP2P, encodeP2P, P2P_TYPE, VOTE_PAGE_SIZE } from '../src/p2p/messages.ts';

const request = {
  t: 'ROUND_REQUEST' as const,
  height: 0x0102030405060708n,
  round: 0x10203040,
  firstValidator: 0x50607080,
  missingPrevotes: 0x8001,
  missingPrecommits: 0x8000,
  needProposal: true,
};

test('ROUND_REQUEST encodes its fixed fields and preserves the high bitmap bit', () => {
  assert.equal(VOTE_PAGE_SIZE, 16);
  const bytes = encodeP2P(request);
  assert.equal(bytes[0], P2P_TYPE.ROUND_REQUEST);
  assert.deepEqual(bytes, Uint8Array.of(
    9,
    1, 2, 3, 4, 5, 6, 7, 8,
    0x10, 0x20, 0x30, 0x40,
    0x50, 0x60, 0x70, 0x80,
    0x80, 0x01,
    0x80, 0x00,
    1,
  ));
  assert.deepEqual(decodeP2P(bytes), request);
});

test('ROUND_REQUEST decoder rejects truncated, trailing, and noncanonical payloads', () => {
  const bytes = encodeP2P(request);
  for (let length = 0; length < bytes.length; length++) {
    assert.throws(() => decodeP2P(bytes.subarray(0, length)), DecodeError, `truncated length ${length}`);
  }
  assert.throws(() => decodeP2P(Uint8Array.of(...bytes, 0)), DecodeError, 'trailing byte');
  const invalidFlag = Uint8Array.from(bytes);
  invalidFlag[invalidFlag.length - 1] = 2;
  assert.throws(() => decodeP2P(invalidFlag), DecodeError, 'noncanonical boolean');
});

test('ROUND_REQUEST encoder accepts only a boolean proposal flag', () => {
  assert.throws(() => encodeP2P({ ...request, needProposal: 2 as unknown as boolean }), /needProposal must be a boolean/);
});

test('legacy STATUS encoding remains byte-for-byte unchanged', () => {
  const legacy = Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 3, 2);
  const message = { t: 'STATUS' as const, height: 12n, round: 3, step: 2 };
  assert.deepEqual(encodeP2P(message), legacy);
  assert.deepEqual(decodeP2P(legacy), message);
});
