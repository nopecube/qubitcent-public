import { equal } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import type { HashFn } from './hash.ts';

const LEAF = new Uint8Array([0x00]);
const NODE = new Uint8Array([0x01]);

/** Largest power of two strictly less than n (n >= 2). */
function split(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function mth(h: HashFn, leaves: Bytes[], start: number, size: number, node = 1, cache?: Map<number, Bytes>): Bytes {
  if (size === 0) return h();
  let digest: Bytes;
  if (size === 1) {
    digest = h(LEAF, leaves[start]!);
  } else {
    const k = split(size);
    const left = mth(h, leaves, start, k, node * 2, cache);
    const right = mth(h, leaves, start + k, size - k, node * 2 + 1, cache);
    digest = h(NODE, left, right);
  }
  cache?.set(node, digest);
  return digest;
}

/** RFC 6962 Merkle tree hash over raw leaf data. Empty list gives h(). */
export function merkleRoot(h: HashFn, leaves: Bytes[]): Bytes {
  return mth(h, leaves, 0, leaves.length);
}

function checkIndex(index: number, size: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= size) {
    throw new RangeError(`merkle index ${index} out of range [0, ${size})`);
  }
}

function path(size: number, index: number, readHash: (node: number, start: number, size: number) => Bytes): Bytes[] {
  checkIndex(index, size);
  const siblings: Bytes[] = [];
  let node = 1;
  let start = 0;
  while (size > 1) {
    const k = split(size);
    if (index - start < k) {
      siblings.push(readHash(node * 2 + 1, start + k, size - k));
      node *= 2;
      size = k;
    } else {
      siblings.push(readHash(node * 2, start, k));
      node = node * 2 + 1;
      start += k;
      size -= k;
    }
  }
  return siblings.reverse();
}

/** RFC 6962 audit path, ordered from the leaf's sibling upward. Throws RangeError for a bad index. */
export function merkleProof(h: HashFn, leaves: Bytes[], index: number): Bytes[] {
  return path(leaves.length, index, (_node, start, size) => mth(h, leaves, start, size));
}

/** Builds a fixed-leaf proof index. A proof reads one cached sibling per tree level. */
export function prepareMerkleProofs(h: HashFn, leaves: Bytes[]): (index: number) => Bytes[] {
  const hashes = new Map<number, Bytes>();
  const size = leaves.length;
  mth(h, leaves, 0, size, 1, hashes);
  return (index: number) => path(size, index, (node) => hashes.get(node)!.slice());
}

/**
 * RFC 9162 section 2.1.3.2 inclusion-proof verification. `leaf` is raw leaf data.
 * Returns false (never throws) for any malformed input or mismatch.
 */
export function verifyMerkleProof(h: HashFn, root: Bytes, leaf: Bytes, index: number, total: number, proof: Bytes[]): boolean {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 0 || total <= 0 || index >= total) return false;
  let fn = index;
  let sn = total - 1;
  let r = h(LEAF, leaf);
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = h(NODE, p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      r = h(NODE, r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && equal(r, root);
}
