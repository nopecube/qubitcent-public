import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeTx, encodeAddress, encodeTx, hex, QC_SUITE_1, QC_SUITE_T2, registryForProfile, U64_MAX, U128_MAX } from '@qubitcent/core';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';
import { buildTx, confirmAndBroadcast, requireMatchingTxId, reviewTransfer } from '../src/index.ts';

const b = (n: number, size = 48): Uint8Array => new Uint8Array(size).fill(n);
const chainId = b(7);
const recipientId = b(8);
const policy = { suiteId: QC_SUITE_1.id, pkA: b(2, 1952), pkB: b(3, 48) };
const network = { chainIdHex: hex(chainId), name: 'Synthetic fixture network', hrp: 'tqc' as const };
const draft = { chainId, accountId: b(1), policy, epoch: 0, sequence: 1n, expiryHeight: 123n, maxFee: 55n,
  body: { type: 'TRANSFER' as const, recipient: recipientId, amount: 900n } };
const M = buildTx(draft).m;
const review = reviewTransfer({ m: M, recipient: encodeAddress('tqc', recipientId), amount: 900n, maxFee: 55n, network });

async function signedPayment(reveal = false) {
  const fixture = await getFixture();
  const wire = reveal ? fixture.transferSeq0Reveal : fixture.transferSeq1;
  const { m, header, body } = decodeTx(wire, registryForProfile('devnet'));
  if (body.type !== 'TRANSFER') throw new Error('expected fixture transfer');
  const input = { m, recipient: encodeAddress('tqc', body.recipient), amount: body.amount, maxFee: header.maxFee,
    network: { ...network, chainIdHex: hex(header.chainId) } };
  return { review: reviewTransfer(input), wire, accountIdHex: hex(header.accountId), input };
}

test('review independently decodes network, recipient, amount and maximum fee from M', () => {
  assert.equal(review.network, network.name);
  assert.equal(review.accountIdHex, hex(draft.accountId));
  assert.equal(review.sequence, draft.sequence);
  assert.equal(review.recipient, encodeAddress('tqc', recipientId));
  assert.equal(review.amount, 900n);
  assert.equal(review.maxFee, 55n);
  assert.equal(review.expiryHeight, 123n);
});

test('review rejects any displayed field mismatch before returning a sendable review', () => {
  assert.throws(() => reviewTransfer({ m: M, recipient: encodeAddress('tqc', b(9)), amount: 900n, maxFee: 55n, network }), /QCE_B_FIELD_MISMATCH/);
  assert.throws(() => reviewTransfer({ m: M, recipient: encodeAddress('tqc', recipientId), amount: 901n, maxFee: 55n, network }), /QCE_B_FIELD_MISMATCH/);
});

test('review checks the full unsigned message, address case and spendable amount range', () => {
  const input = { m: M, recipient: review.recipient, amount: review.amount, maxFee: review.maxFee, network };
  assert.equal(reviewTransfer({ ...input, recipient: review.recipient.toUpperCase() }).recipient, review.recipient);
  assert.throws(() => reviewTransfer({ ...input, recipient: 'T' + review.recipient.slice(1) }));
  assert.throws(() => reviewTransfer({ ...input, m: new Uint8Array([...M, 0]) }), /FIELD_MISMATCH/);
  const examine = (amount: bigint, sequence = 1n, expiryHeight = 123n) => reviewTransfer({ ...input, amount,
    m: buildTx({ ...draft, sequence, expiryHeight, body: { ...draft.body, amount } }).m });
  assert.equal(examine(U128_MAX - draft.maxFee).amount, U128_MAX - draft.maxFee);
  assert.throws(() => examine(0n), /TRANSFER_RANGE/);
  assert.throws(() => examine(U128_MAX - draft.maxFee + 1n), /TRANSFER_RANGE/);
  assert.throws(() => examine(1n, U64_MAX), /TRANSFER_RANGE/);
  assert.throws(() => examine(1n, 1n, 0n), /TRANSFER_RANGE/);
});

test('the single-payment lock belongs to the independently reviewed sender', async () => {
  let calls = 0;
  const options = { review, confirmed: true, accountIdHex: hex(draft.accountId),
    lock: { request: async <T>(_name: string, callback: () => Promise<T>) => { calls++; return callback(); } },
    sign: async () => { calls++; return b(1); }, broadcast: async () => { calls++; } };
  await assert.rejects(confirmAndBroadcast({ ...options, accountIdHex: hex(b(2)) }), /TRANSFER_REVIEW_REQUIRED/);
  await assert.rejects(confirmAndBroadcast({ ...options, review: { ...review, amount: 1n } }), /TRANSFER_REVIEW_REQUIRED/);
  assert.equal(calls, 0);
});

test('review snapshots its bytes and send refuses a mutated snapshot', async () => {
  const copied = reviewTransfer({ m: M, recipient: encodeAddress('tqc', recipientId), amount: 900n, maxFee: 55n, network });
  const originalFirst = copied.m[0];
  copied.m[0] = 0;
  assert.notEqual(originalFirst, 0);
  let signed = 0;
  await assert.rejects(() => confirmAndBroadcast({ review: copied, confirmed: true, accountIdHex: hex(draft.accountId), lock: { request: async (_name, callback) => callback() }, sign: async () => { signed++; return b(1); }, broadcast: async () => 'accepted' }), /REVIEW_BYTES_CHANGED/);
  assert.equal(signed, 0);
});

test('cancel never signs or broadcasts; confirmed flow signs and broadcasts under the send lock', async () => {
  let signed = 0; let broadcast = 0; let locked = 0;
  const { review, wire, accountIdHex } = await signedPayment();
  const o = { review, accountIdHex, lock: { request: async <T>(name: string, callback: () => Promise<T>) => {
    assert.equal(name, 'qc-send:' + accountIdHex); locked++; return callback(); } },
    sign: async (m: Uint8Array) => { assert.deepEqual(m, review.m); signed++; return wire; }, broadcast: async () => { broadcast++; return 'accepted'; } };
  assert.deepEqual(await confirmAndBroadcast({ ...o, confirmed: false }), { status: 'cancelled' });
  assert.equal(signed, 0); assert.equal(broadcast, 0); assert.equal(locked, 0);
  assert.deepEqual(await confirmAndBroadcast({ ...o, confirmed: true }), { status: 'sent', result: 'accepted' });
  assert.equal(signed, 1); assert.equal(broadcast, 1); assert.equal(locked, 1);
  const changed = wire.slice();
  changed[review.m.length - 1] ^= 1;
  for (const tx of [changed, wire.slice(0, review.m.length + 1)]) {
    await assert.rejects(confirmAndBroadcast({ ...o, confirmed: true, sign: async () => tx }), /TRANSFER_SIGNER_MISMATCH/);
  }
  assert.equal(broadcast, 1);
  const first = await signedPayment(true);
  assert.throws(() => reviewTransfer({ ...first.input, m: first.wire }), /FIELD_MISMATCH/);
  await confirmAndBroadcast({ ...o, confirmed: true, review: first.review, accountIdHex: first.accountIdHex, sign: async () => first.wire });
  assert.equal(broadcast, 2);
});

test('only a first spend may carry the initial policy, which must match the signed header', async () => {
  const first = await signedPayment(true);
  const later = await signedPayment();
  const registry = registryForProfile('testnet');
  const initial = decodeTx(first.wire, registry);
  const next = decodeTx(later.wire, registry);
  const lock = { request: async <T>(_name: string, callback: () => Promise<T>) => callback() };
  let broadcasts = 0;
  for (const [payment, wire] of [
    [first, encodeTx(initial.m, { ...initial.witness, reveal: null })],
    [first, encodeTx(initial.m, { ...initial.witness, reveal: policy })],
    [later, encodeTx(next.m, { ...next.witness, reveal: initial.witness.reveal })],
  ] as const) {
    await assert.rejects(confirmAndBroadcast({ ...payment, confirmed: true, lock, sign: async () => wire,
      broadcast: async () => { broadcasts++; } }), /TRANSFER_SIGNER_MISMATCH/);
  }
  assert.equal(broadcasts, 0);
});

test('RPC acknowledgement must match the locally computed transaction ID', () => {
  const localId = 'ab'.repeat(48);
  assert.deepEqual(requireMatchingTxId(localId, { txIdHex: localId, code: 'OK' }), { txIdHex: localId, code: 'OK' });
  assert.throws(() => requireMatchingTxId(localId, { txIdHex: 'cd'.repeat(48), code: 'OK' }), /TX_ID_MISMATCH/);
  assert.throws(() => requireMatchingTxId(localId, { code: 'OK' }), /TX_ID_MISMATCH/);
});

test('a stale session after signing never reaches broadcast', async () => {
  const { review, wire, accountIdHex } = await signedPayment();
  const events: string[] = [];
  await assert.rejects(confirmAndBroadcast({
    review, confirmed: true, accountIdHex,
    lock: { request: async (_name, callback) => callback() },
    sign: async () => { events.push('sign'); return wire; },
    recheck: async () => {
      events.push('check');
      if (events.includes('sign')) throw new Error('session locked');
    },
    broadcast: async () => { events.push('broadcast'); },
  }), /session locked/);
  assert.deepEqual(events, ['check', 'sign', 'check']);
});

test('only an explicit devnet pin can submit a T2 single transfer, even if a caller changes the draft', async () => {
  const { carol, tx } = await getFixture();
  const { m, header, body, witness } = decodeTx(tx.carolTransfer, registryForProfile('devnet'));
  if (body.type !== 'TRANSFER') throw new Error('expected fixture transfer');
  assert.equal(witness.suiteId, QC_SUITE_T2.id);
  const input = { m, recipient: encodeAddress('tqc', body.recipient), amount: body.amount, maxFee: header.maxFee,
    network: { ...network, name: 'devnet', chainIdHex: hex(header.chainId), suites: new Map([[QC_SUITE_T2.id, QC_SUITE_T2]]) } };
  const knownPolicy = policyOf(carol);
  const firstSpend = encodeTx(m, { ...witness, reveal: knownPolicy });
  let broadcasts = 0;
  const send = (review: ReturnType<typeof reviewTransfer>, wire: Uint8Array) => confirmAndBroadcast({
    review, confirmed: true, accountIdHex: hex(header.accountId), lock: { request: (_name, callback) => callback() },
    sign: async () => wire, broadcast: async () => { broadcasts++; },
  });
  const draft = { ...input, networkProfile: 'devnet' as 'devnet' | 'testnet' };
  const pinned = reviewTransfer(draft);
  draft.networkProfile = 'testnet';
  assert.equal((await send(pinned, firstSpend)).status, 'sent');
  const existing = reviewTransfer({ ...input, networkProfile: 'devnet', knownPolicy });
  assert.equal((await send(existing, tx.carolTransfer)).status, 'sent');
  await assert.rejects(send(existing, firstSpend), /TRANSFER_SIGNER_MISMATCH/);
  await assert.rejects(send(pinned, tx.carolTransfer), /TRANSFER_SIGNER_MISMATCH/);
  const explicitTestnet = reviewTransfer(draft);
  draft.networkProfile = 'devnet';
  for (const restricted of [reviewTransfer(input), explicitTestnet]) {
    await assert.rejects(send(restricted, firstSpend), /TRANSFER_SIGNER_MISMATCH/);
  }
  assert.throws(() => reviewTransfer({ ...input, knownPolicy }), /WRONG_NETWORK/);
  assert.throws(() => reviewTransfer({ ...draft, knownPolicy: policy }), /POLICY_MISMATCH/);
  assert.throws(() => reviewTransfer({ ...draft, network: { ...input.network, hrp: 'qc' } }), /WRONG_NETWORK/);
  assert.equal(broadcasts, 2);
});
