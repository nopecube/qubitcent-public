import { U128_MAX } from '@qubitcent/core';

export type AmountErrorCode = 'EMPTY' | 'FORMAT' | 'NEGATIVE' | 'TOO_MANY_DECIMALS' | 'OVERFLOW';
export class AmountError extends Error {
  readonly code: AmountErrorCode;
  constructor(code: AmountErrorCode) { super(code); this.code = code; this.name = 'AmountError'; }
}

function validateDecimals(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new RangeError('decimals must be 0..18');
}

export function parseAmount(input: string, decimals = 8): bigint {
  const s = input.trim();
  if (!s) throw new AmountError('EMPTY');
  if (s.startsWith('-')) throw new AmountError('NEGATIVE');
  validateDecimals(decimals);
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) throw new AmountError('FORMAT');
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new AmountError('TOO_MANY_DECIMALS');
  const result = BigInt(whole!) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  if (result > U128_MAX) throw new AmountError('OVERFLOW');
  return result;
}

export function formatAmount(value: bigint, decimals = 8): string {
  validateDecimals(decimals);
  if (value < 0n || value > U128_MAX) throw new RangeError('amount must be u128');
  const unit = 10n ** BigInt(decimals);
  const whole = value / unit;
  const fraction = (value % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}
