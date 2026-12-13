import { DecodeError } from './errors.ts';

export type Bytes = Uint8Array;

export const U64_MAX = (1n << 64n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;

export function hex(b: Bytes): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(s: string): Bytes {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new RangeError('invalid hex string');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Joins any number of parts without spreading them into a call (no stack growth with the part count). */
export function concatAll(parts: readonly Bytes[]): Bytes {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function concat(...parts: Bytes[]): Bytes {
  return concatAll(parts);
}

export function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Encodes a 7-bit ASCII string; throws RangeError on any other character. */
export function ascii(s: string): Bytes {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x7f) throw new RangeError('non-ASCII character');
    out[i] = c;
  }
  return out;
}

function checkInt(n: number, max: number): void {
  if (!Number.isInteger(n) || n < 0 || n > max) throw new RangeError(`value out of range: ${n}`);
}

function checkBig(n: bigint, max: bigint): void {
  if (typeof n !== 'bigint' || n < 0n || n > max) throw new RangeError(`value out of range: ${String(n)}`);
}

/** QCE-1 writer: unsigned big-endian integers, raw bytes without length prefix. */
export class Writer {
  #chunks: Bytes[] = [];

  #push(b: Bytes): this {
    this.#chunks.push(b);
    return this;
  }

  u8(n: number): this {
    checkInt(n, 0xff);
    return this.#push(Uint8Array.of(n));
  }

  u16(n: number): this {
    checkInt(n, 0xffff);
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n);
    return this.#push(b);
  }

  u32(n: number): this {
    checkInt(n, 0xffffffff);
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n);
    return this.#push(b);
  }

  u64(n: bigint): this {
    checkBig(n, U64_MAX);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, n);
    return this.#push(b);
  }

  u128(n: bigint): this {
    checkBig(n, U128_MAX);
    const b = new Uint8Array(16);
    const v = new DataView(b.buffer);
    v.setBigUint64(0, n >> 64n);
    v.setBigUint64(8, n & U64_MAX);
    return this.#push(b);
  }

  /** Appends raw bytes with no length prefix. */
  bytes(b: Bytes): this {
    return this.#push(Uint8Array.from(b));
  }

  /** Appends exactly `len` bytes; throws RangeError on any other length. */
  fixed(b: Bytes, len: number): this {
    if (b.length !== len) throw new RangeError(`expected ${len} bytes, got ${b.length}`);
    return this.#push(Uint8Array.from(b));
  }

  finish(): Bytes {
    return concatAll(this.#chunks);
  }
}

/** QCE-1 reader: short reads and (via end()) trailing bytes throw DecodeError. */
export class Reader {
  #b: Bytes;
  #v: DataView;
  offset = 0;

  constructor(b: Bytes) {
    this.#b = b;
    this.#v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }

  #take(n: number): number {
    if (n > this.#b.length - this.offset) throw new DecodeError(`short read: need ${n} bytes at offset ${this.offset}`);
    const at = this.offset;
    this.offset += n;
    return at;
  }

  u8(): number {
    return this.#v.getUint8(this.#take(1));
  }

  u16(): number {
    return this.#v.getUint16(this.#take(2));
  }

  u32(): number {
    return this.#v.getUint32(this.#take(4));
  }

  u64(): bigint {
    return this.#v.getBigUint64(this.#take(8));
  }

  u128(): bigint {
    const at = this.#take(16);
    return (this.#v.getBigUint64(at) << 64n) | this.#v.getBigUint64(at + 8);
  }

  fixed(len: number): Bytes {
    const at = this.#take(len);
    return this.#b.slice(at, at + len);
  }

  rest(): Bytes {
    return this.fixed(this.remaining());
  }

  remaining(): number {
    return this.#b.length - this.offset;
  }

  end(): void {
    if (this.remaining() !== 0) throw new DecodeError(`${this.remaining()} trailing bytes`);
  }
}
