import {
  BLOCK_HEADER_BYTES, encodeResultLeaf, fromHex, MAX_OTHER_BYTES, MAX_TRANSFER_BYTES, maxTxBytes,
  peekTxType, sha256, verifyMerkleProof,
} from '@qubitcent/core';
import type { Bytes, ChainParams, TxResult } from '@qubitcent/core';

function path(value: unknown, depth: number): Bytes[] {
  if (!Array.isArray(value) || value.length > depth) throw new Error('Invalid receipt path length');
  return value.map(sibling => {
    if (typeof sibling !== 'string' || !/^[a-f0-9]{64}$/.test(sibling)) throw new Error('Invalid receipt path hash');
    return fromHex(sibling);
  });
}

/** Both trees use the same position. Index and total are bounded path hints, never returned as certified facts. */
export function compactEvidence(
  proof: Record<string, unknown>, index: number, execution: TxResult, dataHash: Bytes, params: ChainParams,
) {
  const { total, txHex } = proof;
  if (proof.version !== 1 || Object.keys(proof).length !== 5 ||
      typeof total !== 'number' || !Number.isSafeInteger(total) || !Number.isSafeInteger(index) ||
      index < 0 || index >= total || typeof txHex !== 'string' || !txHex.length || txHex.length % 2 ||
      txHex.length > 2 * Math.max(MAX_OTHER_BYTES, MAX_TRANSFER_BYTES) || !/^[a-f0-9]+$/.test(txHex)) {
    throw new Error('Invalid compact receipt');
  }
  // Each transaction has a u32 length. Even an otherwise empty H1 needs a header,
  // transaction count, evidence count and last-commit flag.
  if (BLOCK_HEADER_BYTES + 9 + 4 * total + txHex.length / 2 > params.maxBlockBytes) {
    throw new Error('Receipt exceeds the chain block limit');
  }
  const raw = fromHex(txHex);
  if (raw.length > maxTxBytes(peekTxType(raw), params.batchTransfers === 1)) {
    throw new Error('Receipt transaction exceeds the chain limit');
  }
  const depth = Math.ceil(Math.log2(total));
  const txPath = path(proof.txPath, depth);
  const resultPath = path(proof.resultPath, depth);
  if (!verifyMerkleProof(sha256, dataHash, sha256(raw), index, total, txPath)) {
    throw new Error('Block transaction commitment mismatch');
  }
  return {
    raw, execution,
    matchesResults: (root: Bytes) => verifyMerkleProof(sha256, root, encodeResultLeaf(execution), index, total, resultPath),
  };
}
