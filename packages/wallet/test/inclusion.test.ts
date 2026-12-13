import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceiptCharge, locateTransaction } from '../src/inclusion.ts';

const id = 'ea'.repeat(48);
const pending = { txIdHex: id, pending: true };
const location = { txIdHex: id, height: '2', index: 0 };

test('a mempool transaction must get a location before verifying the certified block and successor', async () => {
  let checks = 0;
  let pauses = 0;
  assert.equal(await locateTransaction(id, async () => ++checks < 3 ? pending : location, async () => { pauses++; }), location);
  assert.equal(checks, 3);
  assert.equal(pauses, 2);
});

test('receipt polling fails closed on a wrong ID, malformed state, cancellation and a bounded wait', async () => {
  let pauses = 0;
  const wait = async () => { pauses++; };
  await assert.rejects(locateTransaction(id, async () => pending), /pending/);
  await assert.rejects(locateTransaction(id, async () => ({ ...pending, txIdHex: 'bc'.repeat(48) }), wait), /ID mismatch/);
  await assert.rejects(locateTransaction(id, async () => ({ ...location, pending: 'yes' }), wait), /unknown/);
  await assert.rejects(locateTransaction(id, async () => ({ ...pending, proof: {} }), wait), /cannot contain/);
  await assert.rejects(locateTransaction(id, async () => pending, async () => { throw Error('lock'); }), /lock/);
  assert.equal(pauses, 0);
  await assert.rejects(locateTransaction(id, async () => pending, wait), /pending/);
  assert.equal(pauses, 10);
});

test('an authenticated receipt must also match the signed fee cap and pinned price without rounding', () => {
  const weight = (1n << 53n) + 1n;
  const price = 99n;
  const fee = price * weight;
  assert.doesNotThrow(() => checkReceiptCharge({ fee, weight }, fee, price));
  assert.throws(() => checkReceiptCharge({ fee, weight }, fee - 1n, price), /execution charge/);
  assert.throws(() => checkReceiptCharge({ fee: fee - 1n, weight }, fee, price), /execution charge/);
  assert.throws(() => checkReceiptCharge({ fee, weight }, fee, price + 1n), /execution charge/);
});
