import test from 'node:test';
import assert from 'node:assert/strict';
import { createNobleBackend, decodeTx, QC_SUITE_1, registryForProfile } from '@qubitcent/core';
import { getFixture } from '../../core/test/fixtures.ts';
import { signTx } from '../src/signer.ts';

test('wallet signs a fixture message with real double signatures and returns a decodable wire transaction', async () => {
  const fixture = await getFixture();
  const registry = registryForProfile('devnet');
  const source = decodeTx(fixture.transferSeq1, registry);
  const wire = await signTx(createNobleBackend(), fixture.alice, QC_SUITE_1, source.m, null);
  const decoded = decodeTx(wire, registry);
  assert.deepEqual(decoded.m, source.m);
  assert.equal(decoded.witness.suiteId, QC_SUITE_1.id);
  assert.equal(decoded.witness.sigA.length > 0, true);
  assert.equal(decoded.witness.sigB.length > 0, true);
});
