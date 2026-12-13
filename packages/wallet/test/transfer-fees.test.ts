import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTx, DEFAULT_PARAMS, equal, registryForProfile, txFee } from '@qubitcent/core';
import type { BuildTxOptions } from '../src/builder.ts';
import { transferFeeBounds } from '../src/builder.ts';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';

test('transfer fee bounds match real signed QC-SUITE-1 fixture bytes with and without policy reveal', async () => {
  const fixture = await getFixture();
  const registry = registryForProfile('devnet');
  const policy = policyOf(fixture.alice);
  for (const [wire, reveal] of [[fixture.transferSeq0Reveal, true], [fixture.transferSeq1, false]] as const) {
    const decoded = decodeTx(wire, registry);
    if (decoded.body.type !== 'TRANSFER') throw new Error('fixture must be a transfer');
    const options: BuildTxOptions = {
      chainId: decoded.header.chainId,
      accountId: decoded.header.accountId,
      policy,
      epoch: decoded.header.policyEpoch,
      sequence: decoded.header.sequence,
      expiryHeight: decoded.header.expiryHeight,
      maxFee: decoded.header.maxFee,
      body: decoded.body,
    };
    const bounds = transferFeeBounds(DEFAULT_PARAMS, options, reveal);
    const suite = registry.get(decoded.witness.suiteId)!;
    const self = equal(decoded.header.accountId, decoded.body.recipient);
    assert.equal(bounds.existing, txFee(DEFAULT_PARAMS, { bytes: decoded.bytes.length, suite, body: decoded.body, sender: decoded.header.accountId, recipientIsNew: false }));
    assert.equal(bounds.newRecipient, txFee(DEFAULT_PARAMS, { bytes: decoded.bytes.length, suite, body: decoded.body, sender: decoded.header.accountId, recipientIsNew: !self }));
  }
  const self = decodeTx(fixture.tx.transferSelf, registry);
  if (self.body.type !== 'TRANSFER') throw new Error('fixture must be a self transfer');
  const selfOptions: BuildTxOptions = {
    chainId: self.header.chainId, accountId: self.header.accountId, policy, epoch: self.header.policyEpoch,
    sequence: self.header.sequence, expiryHeight: self.header.expiryHeight, maxFee: self.header.maxFee, body: self.body,
  };
  const selfBounds = transferFeeBounds(DEFAULT_PARAMS, selfOptions, false);
  assert.equal(selfBounds.newRecipient, selfBounds.existing);

  const firstSpend = decodeTx(fixture.transferSeq1, registry);
  if (firstSpend.body.type !== 'TRANSFER') throw new Error('fixture must be a transfer');
  const options: BuildTxOptions = {
    chainId: firstSpend.header.chainId, accountId: firstSpend.header.accountId, policy, epoch: firstSpend.header.policyEpoch,
    sequence: firstSpend.header.sequence, expiryHeight: firstSpend.header.expiryHeight, maxFee: firstSpend.header.maxFee, body: firstSpend.body,
  };
  assert.ok(1_000_000n < transferFeeBounds(DEFAULT_PARAMS, options, false).newRecipient);
  assert.throws(() => transferFeeBounds(DEFAULT_PARAMS, { ...options, policy: { ...policy, suiteId: 0xf002 } }, false), /QC-SUITE-1 only/);
  assert.throws(() => transferFeeBounds(DEFAULT_PARAMS, { ...options, body: { type: 'VALIDATOR_BOND', amount: 1n } }, false), /TRANSFER body/);
});
