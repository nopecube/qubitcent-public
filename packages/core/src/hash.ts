import { sha3_384 as nobleSha3_384 } from '@noble/hashes/sha3.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { ascii, concatAll } from './bytes.ts';
import type { Bytes } from './bytes.ts';

/** A hash over the concatenation of its parts. */
export type HashFn = (...parts: Bytes[]) => Bytes;

const wrap = (f: (data: Uint8Array) => Uint8Array): HashFn => (...parts) => f(parts.length === 1 ? parts[0]! : concatAll(parts));

/** SHA3-384 (application hashes and identifiers). */
export const sha3_384: HashFn = wrap(nobleSha3_384);

/** SHA-256 (consensus hashes). */
export const sha256: HashFn = wrap(nobleSha256);

/** SHA3-384(ascii(tag) || parts). */
export const taggedHash = (tag: string, ...parts: Bytes[]): Bytes => sha3_384(ascii(tag), ...parts);
