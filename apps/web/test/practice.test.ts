import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAmount } from '@qubitcent/wallet';
import { initialBalance, practiceFee, practiceQuote, practiceStep, startPractice } from '../src/lib/practice.ts';

const draft = (raw: string, decimal = '.') => ({ raw, decimal });

test('practice charges one simulated fee only after review and never repeats on double confirmation', () => {
  assert.equal(practiceStep(startPractice, { type: 'confirm' }), startPractice);
  const review = practiceStep(startPractice, { type: 'review', draft: draft('1') });
  assert.equal(review.balance, initialBalance);
  assert.deepEqual(practiceStep(review, { type: 'back' }), startPractice);
  const done = practiceStep(review, { type: 'confirm' });
  assert.equal(practiceFee, 507920n);
  assert.equal(done.balance, parseAmount('8.9949208'));
  assert.equal(practiceStep(done, { type: 'confirm' }), done);
  assert.equal(practiceStep(done, { type: 'back' }), done);
  const again = practiceStep(done, { type: 'another' });
  assert.equal(again.balance, done.balance);
  assert.equal(practiceStep(again, { type: 'reset' }), startPractice);
});

test('practice validates the exact fee boundary and cannot create funds', () => {
  for (const raw of ['', '0', '-2', '10', '9.99492081', '0.000000001', '1e2', '0x2', '1,000', '9'.repeat(33)]) {
    assert.equal(practiceQuote(initialBalance, draft(raw)), null);
    assert.equal(practiceStep(startPractice, { type: 'review', draft: draft(raw) }), startPractice);
  }
  assert.equal(practiceQuote(initialBalance + 1n, draft('1')), null);
  assert.equal(practiceQuote(practiceFee + 1n, draft('0.00000001'))?.after, 0n);
  const review = practiceStep(startPractice, { type: 'review', draft: draft('9.9949208') });
  const done = practiceStep(review, { type: 'confirm' });
  assert.equal(done.balance, 0n);
  assert.equal(practiceStep(done, { type: 'another' }), done);
  assert.equal(practiceStep(done, { type: 'reset' }).balance, initialBalance);
});

test('practice keeps the entry decimal mark when language changes and reconciles each amount exactly', () => {
  const expected = practiceQuote(initialBalance, draft('1.50'));
  assert.ok(expected);
  assert.equal(expected.total, expected.amount + practiceFee);
  assert.equal(expected.after + expected.total, expected.before);
  assert.deepEqual(practiceQuote(initialBalance, draft('1,50', ',')), expected);
  assert.deepEqual(practiceQuote(initialBalance, draft('١٫٥٠', '٫')), expected);
  assert.equal(practiceQuote(initialBalance, draft('1.50', ',')), null);
});
