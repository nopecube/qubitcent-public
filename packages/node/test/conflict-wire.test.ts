import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLOCK_HEADER_BYTES, DecodeError, decodeHeader, headerHash } from '@qubitcent/core';
import type { Header } from '@qubitcent/core';
import { decodeP2P, encodeP2P } from '../src/p2p/messages.ts';
import type { CertifiedHeader, P2PMessage } from '../src/p2p/messages.ts';

const header = { ...decodeHeader(new Uint8Array(BLOCK_HEADER_BYTES)), height: 1n, timeMs: 10n };

const pair = (h: Header, round: number): CertifiedHeader => ({
  header: h,
  commit: { height: h.height, round, blockId: headerHash(h), signatures: [] },
});

const report: Extract<P2PMessage, { t: 'COMMIT_CONFLICT' }> = {
  t: 'COMMIT_CONFLICT',
  proof: {
    height: header.height,
    local: pair(header, 0),
    competing: pair({ ...header, timeMs: 11n }, 1),
  },
};

test('the conflict message round-trips both headers and their commits', () => {
  // This test covers wire encoding. The engine must authenticate the certificates before halting.
  const bytes = encodeP2P(report);
  assert.deepEqual(decodeP2P(bytes), report);
  assert.throws(() => decodeP2P(bytes.subarray(0, bytes.length - 1)), DecodeError);
});

test('the conflict message requires two different headers of the same chain and height', () => {
  for (const competing of [
    report.proof.local,
    pair({ ...header, height: 2n }, 1),
    pair({ ...header, chainId: new Uint8Array(header.chainId.length).fill(1) }, 1),
  ]) {
    assert.throws(() => encodeP2P({ ...report, proof: { ...report.proof, competing } }), /inconsistent certified-header pair/);
  }
});
