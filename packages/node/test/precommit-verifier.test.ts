import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ALGOS,
  CTX,
  CryptoBackendError,
  QC_SUITE_1,
  VOTE_TYPE,
  ascii,
  consVerify,
  equal,
  voteSignBytes,
} from '@qubitcent/core';
import type { AlgoId, Bytes, CryptoBackend, KeyPair } from '@qubitcent/core';
import { PrecommitVerifier } from '../src/consensus/precommit-verifier.ts';

const makeInputs = () => {
  const keyA = new Uint8Array(ALGOS[QC_SUITE_1.algoA].pkLen).fill(0x11);
  const keyB = new Uint8Array(ALGOS[QC_SUITE_1.algoB].pkLen).fill(0x22);
  const sigA = new Uint8Array(ALGOS[QC_SUITE_1.algoA].sigLen).fill(0x33);
  const sigB = new Uint8Array(ALGOS[QC_SUITE_1.algoB].sigLen).fill(0x44);
  const consKey = new Uint8Array([...keyA, ...keyB]);
  const signature = new Uint8Array([...sigA, ...sigB]);
  const vote = (height: bigint, round: number, blockId: Bytes | null) => voteSignBytes(new Uint8Array(48), {
    type: VOTE_TYPE.PRECOMMIT,
    height,
    round,
    blockId,
    timestampMs: 123n,
  });
  return { keyA, keyB, sigA, sigB, consKey, signature, vote };
};

const countingBackend = (expected: ReturnType<typeof makeInputs>) => {
  let verifyCalls = 0;
  const backend: CryptoBackend = {
    name: 'openssl',
    async keygen(_algo: AlgoId): Promise<KeyPair> { throw new Error('unused'); },
    async keyFromSecret(_algo: AlgoId, _secret: Bytes): Promise<KeyPair> { throw new Error('unused'); },
    async sign(_algo: AlgoId, _secret: Bytes, _message: Bytes, _context: Bytes): Promise<Bytes> { throw new Error('unused'); },
    async verify(algo, publicKey, message, context, signature): Promise<boolean> {
      verifyCalls++;
      const expectedKey = algo === QC_SUITE_1.algoA ? expected.keyA : expected.keyB;
      const expectedSig = algo === QC_SUITE_1.algoA ? expected.sigA : expected.sigB;
      return equal(publicKey, expectedKey) && equal(message, expected.vote(10n, 3, new Uint8Array(32).fill(7))) &&
        equal(context, ascii(CTX.cons)) && equal(signature, expectedSig);
    },
  };
  return { backend, calls: () => verifyCalls };
};

test('live precommit receipt reuses only exact previous-height dual-signature inputs', async () => {
  const input = makeInputs();
  const message = input.vote(10n, 3, new Uint8Array(32).fill(7));
  const { backend, calls } = countingBackend(input);
  const cache = new PrecommitVerifier();
  cache.enterHeight(10n, 1);

  assert.equal(await consVerify(backend, input.consKey, message, CTX.cons, input.signature), true);
  assert.equal(calls(), 2);
  const sourceKey = Buffer.from(input.consKey);
  const sourceMessage = Buffer.from(message);
  const sourceSignature = Buffer.from(input.signature);
  const blockId = new Uint8Array(32).fill(7);
  const slot = { height: 10n, validatorIndex: 0, round: 3, blockId };
  cache.rememberVerified({ ...slot, round: 0, blockId: null }, input.consKey, input.vote(10n, 0, null), input.signature);
  cache.rememberVerified(slot, sourceKey, sourceMessage, sourceSignature);
  cache.rememberVerified({ ...slot, round: 4, blockId: null }, input.consKey, input.vote(10n, 4, null), input.signature);
  cache.rememberVerified({ ...slot, round: 1 }, input.consKey, input.vote(10n, 1, blockId), input.signature);
  sourceKey.fill(0);
  sourceMessage.fill(0);
  sourceSignature.fill(0);
  cache.enterHeight(11n, 1);

  const cachedBackend = cache.forHeight(backend, 10n);
  assert.equal(await consVerify(cachedBackend, input.consKey, message, CTX.cons, input.signature), true);
  assert.equal(calls(), 2, 'immutable snapshots of Buffer-backed inputs should reuse both primitive signatures');

  const changedKey = input.consKey.slice();
  changedKey[0] ^= 1;
  assert.equal(await consVerify(cachedBackend, changedKey, message, CTX.cons, input.signature), false);
  assert.equal(calls(), 3, 'altered public key must fall back to backend verification');

  const changedSignature = input.signature.slice();
  changedSignature[0] ^= 1;
  assert.equal(await consVerify(cachedBackend, input.consKey, message, CTX.cons, changedSignature), false);
  assert.equal(calls(), 4, 'altered signature must fall back and preserve suite A short-circuit');

  const changedSignatureB = input.signature.slice();
  changedSignatureB[changedSignatureB.length - 1] ^= 1;
  assert.equal(await consVerify(cachedBackend, input.consKey, message, CTX.cons, changedSignatureB), false);
  assert.equal(calls(), 5, 'cached suite A must still verify altered suite B with the backend and fail');

  assert.equal(await consVerify(cachedBackend, input.consKey, input.vote(10n, 3, null), CTX.cons, input.signature), false);
  assert.equal(calls(), 6, 'changed vote flag/block id must fall back');
  assert.equal(await consVerify(cachedBackend, input.consKey, input.vote(11n, 3, new Uint8Array(32).fill(7)), CTX.cons, input.signature), false);
  assert.equal(calls(), 7, 'changed height must fall back');
  assert.equal(await consVerify(cachedBackend, input.consKey, input.vote(10n, 4, new Uint8Array(32).fill(7)), CTX.cons, input.signature), false);
  assert.equal(calls(), 8, 'changed round must fall back');
  assert.equal(await consVerify(cachedBackend, input.consKey, message, 'other-context', input.signature), false);
  assert.equal(calls(), 9, 'changed context must fall back');

  assert.equal(await consVerify(cache.forHeight(backend, 9n), input.consKey, message, CTX.cons, input.signature), true);
  assert.equal(calls(), 11, 'receipt is scoped to the exact previous height');

  const failingBackend: CryptoBackend = {
    ...backend,
    async verify(algo, publicKey, verifyMessage, context, signature): Promise<boolean> {
      if (algo === QC_SUITE_1.algoB) throw new CryptoBackendError('openssl', algo, new Error('injected verifier failure'));
      return backend.verify(algo, publicKey, verifyMessage, context, signature);
    },
  };
  await assert.rejects(consVerify(cache.forHeight(failingBackend, 10n), input.consKey, message, CTX.cons, changedSignatureB), CryptoBackendError);

  cache.enterHeight(12n, 1);
  assert.equal(await consVerify(cachedBackend, input.consKey, message, CTX.cons, input.signature), true);
  assert.equal(calls(), 11, 'a previously returned backend view remains bound to its original index generation');
});
