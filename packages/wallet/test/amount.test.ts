import test from 'node:test';
import assert from 'node:assert/strict';
import { AmountError, formatAmount, parseAmount } from '../src/amount.ts';

test('amount conversion uses eight fixed base-unit decimals', () => {
  assert.equal(parseAmount('12.34000001'), 1_234_000_001n);
  assert.equal(formatAmount(1_234_000_001n), '12.34000001');
  assert.equal(formatAmount(100_000_000n), '1');
});

test('amount parser rejects negative, malformed, over-precise and overflowing values with codes', () => {
  for (const [value, code] of [['-1', 'NEGATIVE'], ['1.000000001', 'TOO_MANY_DECIMALS'], ['1e8', 'FORMAT'], ['340282366920938463463374607431768211456', 'OVERFLOW']] as const) {
    assert.throws(() => parseAmount(value), (error: unknown) => error instanceof AmountError && error.code === code);
  }
});

test('format and parse agree at every supported precision including the full u128 range', () => {
  const max = (1n << 128n) - 1n;
  for (let decimals = 0; decimals <= 18; decimals++) {
    for (const value of [0n, 1n, (1n << 53n) + 1n, max]) {
      assert.equal(parseAmount(formatAmount(value, decimals), decimals), value);
    }
  }
  for (const invalid of [-1, 0.5, 19, Infinity]) {
    assert.throws(() => formatAmount(1n, invalid), RangeError);
    assert.throws(() => parseAmount('1', invalid), RangeError);
  }
});
