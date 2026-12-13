import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountIdOf, chainIdOf, consKeyOf, CTX, decodeAddress, decodeTx, DEFAULT_PARAMS, encodeAddress, encodePolicy,
  encodeTx, hex, paramsToJson, QC_SUITE_1, registryForProfile, suiteSign, U64_MAX, U128_MAX,
} from '@qubitcent/core';
import type { Genesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';
import {
  batchTransferFeeBounds, confirmAndBroadcast, prepareBatchTransfer, reviewBatchTransfer, reviewTransfer, signTx,
} from '../src/index.ts';
import type { BatchTransferOptions, BuildTxOptions, SendLock } from '../src/index.ts';

const params = { ...DEFAULT_PARAMS, batchTransfers: 1 as const };
const payment = (n: number) => {
  const recipient = new Uint8Array(48);
  recipient[47] = n;
  return { recipient: encodeAddress('tqc', recipient), amount: BigInt(100 + n) };
};

async function draft(n = 2, revealPolicy = false): Promise<BatchTransferOptions> {
  const { alice, val1 } = await getFixture();
  const policy = policyOf(alice);
  const operatorPolicy = hex(encodePolicy(policy));
  const genesis: Genesis = {
    networkProfile: 'devnet', addressHrp: 'tqc', chainName: 'wallet-batch', params: paramsToJson(params),
    genesisTimeMs: 1_800_000_000_000, reserve: '0', genesisSupply: (params.minSelfBond + 100_000_000n).toString(),
    accounts: [{ policy: operatorPolicy, balance: '100000000' }],
    validators: [{ operatorPolicy, consKey: hex(consKeyOf(val1)), selfBond: params.minSelfBond.toString() }],
  };
  const chainId = chainIdOf(genesis);
  return {
    genesis, network: { hrp: 'tqc', name: genesis.chainName, chainIdHex: hex(chainId) }, chainId,
    accountId: accountIdOf(chainId, policy), policy, epoch: 0, sequence: revealPolicy ? 0n : 1n, revealPolicy,
    expiryHeight: 500n, maxFee: 20_000_000n, outputs: Array.from({ length: n }, (_, i) => payment(n - i)),
  };
}

test('32 paired payments are canonical, immutable and priced as one dual witness plus every write and creation', async () => {
  const intended = Array.from({ length: 32 }, (_, i) => payment(i + 1));
  for (const reveal of [false, true]) {
    const options = await draft(32, reveal);
    const review = prepareBatchTransfer(params, options);
    assert.deepEqual(review.outputs, intended);
    assert.equal(review.total, intended.reduce((sum, o) => sum + o.amount, 0n));
    assert.equal(review.maxFee, options.maxFee);
    assert.equal(review.m.length, 2242);
    const existing = 2_077_780n + (reveal ? 20_020n : 0n);
    assert.deepEqual(review.fees, { existing, allNew: existing + 32n * params.wNew });
    assert.deepEqual(reviewBatchTransfer(params, options, review.m), review);
    assert.equal(options.outputs[0].amount, intended[31].amount);
    options.outputs[0].amount++;
    assert.deepEqual(review.outputs, intended);
    assert.ok(Object.isFrozen(review) && Object.isFrozen(review.outputs) && review.outputs.every(Object.isFrozen));
    const built: BuildTxOptions = { ...options, body: { type: 'TRANSFER_BATCH', outputs: intended.map(o =>
      ({ recipient: decodeAddress(o.recipient), amount: o.amount })) } };
    assert.deepEqual(batchTransferFeeBounds(params, built, reveal), review.fees);
    assert.throws(() => batchTransferFeeBounds(DEFAULT_PARAMS, built, reveal), /BATCH_DISABLED/);
  }
});

test('batch approval binds the network, genesis, sender, amounts and maximum fee to the entire unsigned message', async () => {
  const options = await draft();
  const { network, genesis } = options;
  const review = prepareBatchTransfer(params, options);
  assert.throws(() => prepareBatchTransfer(DEFAULT_PARAMS, options), /BATCH_DISABLED/);
  assert.throws(() => prepareBatchTransfer({ ...params, wWrite: 0n }, options), /BATCH_PARAMS_MISMATCH/);
  for (const change of [
    { network: { ...network, hrp: 'qc' } }, { network: { ...network, chainIdHex: '00'.repeat(48) } },
    { genesis: { ...genesis, networkProfile: 'mainnet' as const } }, { genesis: { ...genesis, reserve: '1' } },
  ]) assert.throws(() => prepareBatchTransfer(params, { ...options, ...change }), /WRONG_NETWORK/);
  for (const change of [
    { sequence: U64_MAX }, { sequence: 0n }, { revealPolicy: true }, { epoch: 2 }, { accountId: new Uint8Array(48) },
    { policy: { ...options.policy, suiteId: 0xf002 }, epoch: 1 },
    { outputs: [payment(1)] }, { outputs: Array.from({ length: 33 }, (_, i) => payment(i)) },
    { outputs: [payment(1), { ...payment(1), recipient: payment(1).recipient.toUpperCase() }] },
    { outputs: [payment(1), { ...payment(2), recipient: encodeAddress('tqc', options.accountId) }] },
    { outputs: [payment(1), { ...payment(2), recipient: encodeAddress('qc', options.accountId) }] },
    { outputs: [payment(1), { ...payment(2), amount: 0n }] },
    { outputs: [payment(1), { ...payment(2), amount: U128_MAX }] },
    { maxFee: review.fees.existing - 1n }, { maxFee: U128_MAX },
  ]) assert.throws(() => prepareBatchTransfer(params, { ...options, ...change }));
  // Header fields, amount and recipient changes, and a trailing byte all fail before signing.
  for (const offset of [108, 163, 171, 187, 241, 257, 321]) {
    const altered = review.m.slice();
    altered[offset] ^= 1;
    assert.throws(() => reviewBatchTransfer(params, options, altered), /QCE_B_/);
  }
  assert.throws(() => reviewBatchTransfer(params, options, new Uint8Array([...review.m, 0])), /FIELD_MISMATCH/);
  assert.throws(() => reviewTransfer({ m: review.m, ...payment(1), maxFee: review.maxFee, network }), /FIELD_MISMATCH/);
});

test('cancel, wrong account lock, substituted review and modified batch cannot reach the signer', async () => {
  const review = prepareBatchTransfer(params, await draft());
  let calls = 0;
  const lock: SendLock = { request: async (_name, callback) => { calls++; return callback(); } };
  const input = { review, confirmed: true, accountIdHex: review.accountIdHex, lock,
    sign: async () => { calls++; return new Uint8Array(); }, broadcast: async () => { calls++; } };
  assert.deepEqual(await confirmAndBroadcast({ ...input, confirmed: false }), { status: 'cancelled' });
  await assert.rejects(confirmAndBroadcast({ ...input, lock: null }), /SEND_LOCK/);
  await assert.rejects(confirmAndBroadcast({ ...input, accountIdHex: '00'.repeat(48) }), /BATCH_REVIEW_REQUIRED/);
  await assert.rejects(confirmAndBroadcast({ ...input, review: { ...review, outputs: [] } }), /BATCH_REVIEW_REQUIRED/);
  review.m[321] ^= 1;
  await assert.rejects(confirmAndBroadcast(input), /REVIEW_BYTES_CHANGED/);
  assert.equal(calls, 0);
});

test('a locked batch checks both real signatures, exact message, context and policy reveal before broadcast', async () => {
  const options = await draft(32, true);
  const review = prepareBatchTransfer(params, options);
  const { alice } = await getFixture();
  const backend = createOpensslBackend();
  const wire = await signTx(backend, alice, QC_SUITE_1, review.m, options.policy);
  assert.equal(wire.length, 23_780);
  const decoded = decodeTx(wire, registryForProfile('devnet'));
  const events: string[] = [];
  const lock: SendLock = { request: async (name, callback) => { events.push(name); return callback(); } };
  const input = {
    review, confirmed: true, accountIdHex: review.accountIdHex, lock,
    sign: async (m: Uint8Array) => { events.push('sign'); assert.deepEqual(m, decoded.m); return wire; },
    recheck: async () => { events.push('check'); },
    broadcast: async (tx: Uint8Array) => { events.push('sent'); assert.deepEqual(tx, wire); return 'ok'; },
  };
  assert.deepEqual(await confirmAndBroadcast(input), { status: 'sent', result: 'ok' });
  assert.deepEqual(events, ['qc-send:' + review.accountIdHex, 'check', 'sign', 'check', 'sent']);
  events.length = 0;
  const bad = (tx: Uint8Array) => confirmAndBroadcast({ ...input, sign: async () => tx });
  const corrupt = (offset: number) => { const copy = wire.slice(); copy[offset] ^= 1; return copy; };
  await assert.rejects(bad(corrupt(review.m.length - 1)), /BATCH_SIGNER_MISMATCH/);
  await assert.rejects(bad(corrupt(review.m.length + 2)), /BATCH_SIGNER_E_SIG_A/);
  await assert.rejects(bad(corrupt(review.m.length + 2 + decoded.witness.sigA.length)), /BATCH_SIGNER_E_SIG_B/);
  await assert.rejects(bad(encodeTx(review.m, { ...decoded.witness, reveal: null })), /BATCH_SIGNER_MISMATCH/);
  const signatures = await suiteSign(backend, QC_SUITE_1, alice, review.m, CTX.cons);
  await assert.rejects(bad(encodeTx(review.m, { ...decoded.witness, ...signatures })), /BATCH_SIGNER_E_SIG_A/);
  assert.ok(!events.includes('sent'));
});
