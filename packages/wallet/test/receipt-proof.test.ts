import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PARAMS, encodeResultLeaf, hex, MAX_OTHER_BYTES, merkleProof, resultsHash, sha256, txRoot,
} from '@qubitcent/core';
import type { TxResult } from '@qubitcent/core';
import { compactEvidence } from '../src/receipt-proof.ts';

// These tests isolate the two commitments. The CLI devnet test exercises real
// signed transfers, block certificates and fee checks against two live sources.
function fixture(total: number, index: number) {
  const txs = Array.from({ length: total }, (_, i) => Uint8Array.of(0xab, i));
  const results: TxResult[] = txs.map((_, i) => ({
    txId: new Uint8Array(48).fill(i), code: 'OK', fee: BigInt(i + 1), weight: BigInt(i + 1),
  }));
  const proof = {
    version: 1, total, txHex: hex(txs[index]!),
    txPath: merkleProof(sha256, txs.map(tx => sha256(tx)), index).map(hex),
    resultPath: merkleProof(sha256, results.map(encodeResultLeaf), index).map(hex),
  };
  return { proof, tx: txs[index]!, execution: results[index]!, dataHash: txRoot(txs), nextResults: resultsHash(results) };
}

test('compact receipts match both signed roots across single, even and uneven trees', () => {
  for (const n of [1, 2, 3, 7, 8, 17]) {
    for (let i = 0; i < n; i++) {
      const { proof, tx, execution, dataHash, nextResults } = fixture(n, i);
      const evidence = compactEvidence(proof, i, execution, dataHash, DEFAULT_PARAMS);
      assert.deepEqual(evidence.raw, tx);
      assert.equal(evidence.matchesResults(nextResults), true);
      assert.equal(evidence.matchesResults(dataHash), false);
    }
  }
});

test('transaction and result proofs must agree on position and bind the exact data', () => {
  const { proof, execution, dataHash, nextResults } = fixture(7, 3);
  const read = (fields = {}, index = 3, row = execution) =>
    compactEvidence({ ...proof, ...fields }, index, row, dataHash, DEFAULT_PARAMS);
  assert.throws(() => read({}, 2), /transaction commitment/);
  assert.throws(() => read({ txHex: 'ab00' }), /transaction commitment/);
  assert.throws(() => read({ txPath: proof.resultPath }), /transaction commitment/);
  assert.equal(read({ resultPath: proof.txPath }).matchesResults(nextResults), false);
  for (const field of [{ txId: new Uint8Array(48) }, { code: 'E_FEE' as const }, { fee: 0n }, { weight: 1n }]) {
    assert.equal(read({}, 3, { ...execution, ...field }).matchesResults(nextResults), false);
  }
});

test('receipt version, wire sizes, path lengths and canonical hashes are bounded before use', () => {
  const { proof, execution, dataHash } = fixture(7, 3);
  for (const field of [
    { version: 2 }, { extra: false }, { total: 3 }, { total: 7.5 }, { total: Number.MAX_SAFE_INTEGER },
    { txHex: 'AB03' }, { txHex: 'a' }, { txHex: '' }, { txHex: '00'.repeat(MAX_OTHER_BYTES + 1) },
    { txPath: null }, { txPath: proof.txPath.slice(1) }, { resultPath: ['00'] },
    { txPath: [...proof.txPath, '00'.repeat(32)] }, { resultPath: ['AB'.repeat(32)] },
  ]) assert.throws(() => compactEvidence({ ...proof, ...field }, 3, execution, dataHash, DEFAULT_PARAMS));
  assert.throws(() => compactEvidence(proof, 3, execution, dataHash, { ...DEFAULT_PARAMS, maxBlockBytes: 370 }), /block limit/);
});
