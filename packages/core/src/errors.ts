import type { ErrorCode } from './constants.ts';

/** A validation failure: the error code and the 1-based validation step that produced it. */
export class QcError extends Error {
  code: ErrorCode;
  step: number;
  constructor(code: ErrorCode, step: number, message?: string) {
    super(message ?? `${code} (step ${step})`);
    this.name = 'QcError';
    this.code = code;
    this.step = step;
  }
}

/** Thrown by Reader on short reads, trailing bytes and other malformed QCE-1 input. */
export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecodeError';
  }
}
