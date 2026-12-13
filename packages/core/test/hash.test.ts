import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ascii, concat, fromHex, hex } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { sha256, sha3_384, taggedHash } from '../src/hash.ts';
import type { HashFn } from '../src/hash.ts';
import { merkleProof, merkleRoot, verifyMerkleProof } from '../src/merkle.ts';

const leavesOf = (n: number): Bytes[] => Array.from({ length: n }, (_, i) => ascii(`leaf-${i}`));

test('sha3-384 abc', () =>
  assert.equal(hex(sha3_384(ascii('abc'))), 'ec01498288516fc926459f58e2c6ad8df9b473cb0fc08c2596da7cf0e49be4b298d88cea927ac7f539f1edf228376d25'));
test('sha256 empty', () => assert.equal(hex(sha256()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'));
test('hashes concatenate their parts', () => {
  assert.deepEqual(sha256(ascii('a'), ascii('bc')), sha256(ascii('abc')));
  assert.deepEqual(sha3_384(ascii('a'), ascii('bc')), sha3_384(ascii('abc')));
});
test('taggedHash = sha3_384(ascii(tag) || parts)', () =>
  assert.deepEqual(taggedHash('TAG', ascii('x'), ascii('y')), sha3_384(ascii('TAGxy'))));

test('merkle root of one leaf is h(0x00||leaf)', () => {
  const d = ascii('hello');
  assert.deepEqual(merkleRoot(sha256, [d]), sha256(new Uint8Array([0]), d));
});
test('merkle root of empty list is h()', () => {
  assert.deepEqual(merkleRoot(sha256, []), sha256());
  assert.deepEqual(merkleRoot(sha3_384, []), sha3_384());
});
test('merkle root of three leaves splits at 2', () => {
  const [a, b, c] = leavesOf(3) as [Bytes, Bytes, Bytes];
  const leaf = (d: Bytes) => sha256(new Uint8Array([0]), d);
  const node = (l: Bytes, r: Bytes) => sha256(new Uint8Array([1]), l, r);
  assert.deepEqual(merkleRoot(sha256, [a, b, c]), node(node(leaf(a), leaf(b)), leaf(c)));
});

const CT_LEAVES = ['', '00', '10', '2021', '3031', '40414243', '5051525354555657', '606162636465666768696a6b6c6d6e6f'].map(fromHex);
const CT_ROOTS = [
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d',
  'fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125',
  'aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77',
  'd37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7',
  '4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4',
  '76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef',
  'ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c',
  '5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328',
];
test('RFC 6962 known-answer roots (SHA-256)', () => {
  // Note: the vector list has 8 leaves; roots for i = 0..8 use the first i leaves.
  for (let i = 0; i <= 8; i++) {
    assert.equal(hex(merkleRoot(sha256, CT_LEAVES.slice(0, i))), CT_ROOTS[i], `i=${i}`);
  }
});

test('merkle proof verifies for every index of 7 leaves', () => {
  const leaves = leavesOf(7);
  const root = merkleRoot(sha256, leaves);
  for (let i = 0; i < 7; i++) {
    assert.equal(verifyMerkleProof(sha256, root, leaves[i]!, i, 7, merkleProof(sha256, leaves, i)), true, `i=${i}`);
  }
});
test('merkle proof fails for wrong leaf', () => {
  const leaves = leavesOf(7);
  const root = merkleRoot(sha256, leaves);
  const proof = merkleProof(sha256, leaves, 3);
  assert.equal(verifyMerkleProof(sha256, root, ascii('nope'), 3, 7, proof), false);
});

for (const [name, h] of [['sha256', sha256], ['sha3_384', sha3_384]] as [string, HashFn][]) {
  test(`merkle proofs: all indexes of sizes 1..17 (${name})`, () => {
    for (let n = 1; n <= 17; n++) {
      const leaves = leavesOf(n);
      const root = merkleRoot(h, leaves);
      for (let i = 0; i < n; i++) {
        const proof = merkleProof(h, leaves, i);
        assert.equal(verifyMerkleProof(h, root, leaves[i]!, i, n, proof), true, `n=${n} i=${i}`);
        if (n > 1) assert.equal(verifyMerkleProof(h, root, leaves[i]!, (i + 1) % n, n, proof), false, `wrong index n=${n} i=${i}`);
        // RFC 9162 verification checks the path shape, not the tree size itself: a total whose audit path for this index has the
        // same length can legitimately yield the same root (e.g. index 0 of 3 vs 4 leaves). Every total with a different length must fail.
        for (let t = 1; t <= 20; t++) {
          if (t === n || i >= t) continue;
          const shapeLen = merkleProof(h, leavesOf(t), i).length;
          if (shapeLen !== proof.length) assert.equal(verifyMerkleProof(h, root, leaves[i]!, i, t, proof), false, );
        }
        assert.equal(verifyMerkleProof(h, root, leaves[i]!, i, n, [...proof, new Uint8Array(h().length)]), false, `extra n=${n} i=${i}`);
        if (proof.length > 0) {
          assert.equal(verifyMerkleProof(h, root, leaves[i]!, i, n, proof.slice(0, -1)), false, `short n=${n} i=${i}`);
          assert.equal(verifyMerkleProof(h, root, leaves[i]!, i, n, proof.slice(1)), false, `short-front n=${n} i=${i}`);
        }
      }
    }
  });
}

test('merkle proof: wrong root and invalid arguments return false, never throw', () => {
  const leaves = leavesOf(5);
  const root = merkleRoot(sha256, leaves);
  const proof = merkleProof(sha256, leaves, 2);
  const bad = new Uint8Array(root);
  bad[0] ^= 1;
  assert.equal(verifyMerkleProof(sha256, bad, leaves[2]!, 2, 5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 2, 0, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 5, 5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, -1, 5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 1.5, 5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 2, 5.5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 2, -5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, Number.NaN, 5, proof), false);
  assert.equal(verifyMerkleProof(sha256, root, leaves[2]!, 0, 1, []), false);
});
test('merkle proof: single-leaf tree has an empty proof', () => {
  const leaves = leavesOf(1);
  assert.deepEqual(merkleProof(sha256, leaves, 0), []);
  assert.equal(verifyMerkleProof(sha256, merkleRoot(sha256, leaves), leaves[0]!, 0, 1, []), true);
});
test('merkleProof throws RangeError for a bad index', () => {
  const leaves = leavesOf(4);
  for (const i of [-1, 4, 1.5, Number.NaN]) assert.throws(() => merkleProof(sha256, leaves, i), RangeError);
  assert.throws(() => merkleProof(sha256, [], 0), RangeError);
});
test('proof elements are concat-compatible with hash output length', () => {
  const proof = merkleProof(sha3_384, leavesOf(6), 5);
  for (const p of proof) assert.equal(p.length, 48);
  assert.equal(concat(...proof).length, 48 * proof.length);
});
