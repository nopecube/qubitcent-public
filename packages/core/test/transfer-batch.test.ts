import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ascii, concat, hex, U128_MAX, U64_MAX, Writer, type Bytes } from '../src/bytes.ts';
import { CTX, HEADER_LEN, MAX_BATCH_OUTPUTS, MAX_TRANSFER_BYTES, TX_TYPE, type ErrorCode } from '../src/constants.ts';
import { createNobleBackend } from '../src/crypto/noble.ts';
import { suiteSign } from '../src/crypto/suite-ops.ts';
import { QC_SUITE_1, registryForProfile } from '../src/crypto/suites.ts';
import { DecodeError } from '../src/errors.ts';
import { applyTx, beginBlock, endBlock, executeBlock, recordTx, type BlockContext } from '../src/execute.ts';
import { txFee, writtenAccountsOf } from '../src/fee.ts';
import { chainIdOf, parseGenesis, type Genesis } from '../src/genesis.ts';
import { DEFAULT_PARAMS, paramsFromJson, paramsToJson, type ChainParams } from '../src/params.ts';
import { policyHash } from '../src/policy.ts';
import { LedgerState } from '../src/state/state.ts';
import { checkBatchOutputs, decodeBody, encodeBody, type TransferOutput } from '../src/tx/bodies.ts';
import { decodeTx, encodeM, encodeTx, maxTxBytes, txTypeName } from '../src/tx/codec.ts';
import { SigCache, staticCheck } from '../src/validate.ts';
import { accountOf, blockCtx, fixtureIds, getFixture, policyOf, putAccount, withBalancedSupply } from './fixtures.ts';

const params: ChainParams = { ...DEFAULT_PARAMS, batchTransfers: 1 };
const registry = registryForProfile('devnet');
const id = (n: number) => new Writer().bytes(new Uint8Array(46)).u16(n).finish();
const outputs: TransferOutput[] = Array.from({ length: 32 }, (_, i) => ({ recipient: id(255 + i), amount: BigInt(i + 1) }));
const body = { type: 'TRANSFER_BATCH' as const, outputs };
const first = outputs[0]!;
const last = outputs[31]!;

test('only opt-in devnet and testnet genesis documents enable batches and change the chain ID', () => {
  const g: Genesis = {
    chainName: 'batch', networkProfile: 'devnet', addressHrp: 'tqc', genesisTimeMs: 1,
    genesisSupply: '0', reserve: '0', accounts: [], validators: [], params: paramsToJson(DEFAULT_PARAMS),
  };
  assert.equal(Object.hasOwn(g.params, 'batchTransfers'), false);
  const enabled = { ...g, params: paramsToJson(params) };
  assert.equal(enabled.params.batchTransfers, 1);
  assert.deepEqual(paramsFromJson(enabled.params), params);
  assert.notDeepEqual(chainIdOf(g), chainIdOf(enabled));
  for (const networkProfile of ['devnet', 'testnet'] as const) {
    const profile = { ...enabled, networkProfile };
    assert.deepEqual(parseGenesis(JSON.stringify(profile)), profile);
  }
  const wrongHrp = { ...enabled, networkProfile: 'testnet' as const, addressHrp: 'qc' as const };
  assert.throws(() => parseGenesis(JSON.stringify(wrongHrp)), /batchTransfers/);
  assert.throws(() => chainIdOf(wrongHrp), /batchTransfers/);
  const main = { ...enabled, networkProfile: 'mainnet' as const, addressHrp: 'qc' as const };
  assert.throws(() => parseGenesis(JSON.stringify(main)), /batchTransfers/);
  assert.throws(() => chainIdOf(main), /batchTransfers/);
  for (const value of [0, 2, true, null, '1', undefined]) {
    assert.throws(() => paramsFromJson({ ...g.params, batchTransfers: value as never }), /batchTransfers/);
  }
  const hidden = Object.defineProperty({ ...g.params }, 'batchTransfers', { value: 1 });
  assert.throws(() => paramsFromJson(hidden), /batchTransfers/);
  for (const overrides of [{ wNew: (1n << 60n).toString() }, { wWrite: (1n << 60n).toString() }, { basePrice: (1n << 107n).toString() }]) {
    assert.doesNotThrow(() => paramsFromJson({ ...g.params, ...overrides }));
    assert.throws(() => paramsFromJson({ ...enabled.params, ...overrides }), /maximum transaction (fee|weight)/);
  }
});

test('batch body has one bounded, strictly ordered, exact-length encoding', () => {
  assert.equal(TX_TYPE.TRANSFER_BATCH, 3);
  assert.equal(txTypeName(3), 'TRANSFER_BATCH');
  assert.equal(maxTxBytes(3), MAX_TRANSFER_BYTES);
  assert.equal(MAX_BATCH_OUTPUTS, 32);
  for (let count = 2; count <= MAX_BATCH_OUTPUTS; count++) {
    const b = { ...body, outputs: outputs.slice(0, count) };
    const wire = encodeBody(b);
    assert.equal(wire.length, 2 + 64 * count);
    assert.deepEqual(wire.slice(0, 2), Uint8Array.of(0, count));
    assert.deepEqual(decodeBody(3, wire, registry), b);
  }
  const raw = encodeBody(body);
  const entry = raw.slice(2, 66);
  const two = Uint8Array.of(0, 2);
  for (const malformed of [
    Uint8Array.of(0, 0), concat(Uint8Array.of(0, 1), entry), concat(Uint8Array.of(0, 33), raw.slice(2), entry),
    raw.slice(0, -1), concat(raw, Uint8Array.of(0)), concat(two, entry, entry), concat(two, raw.slice(66, 130), entry),
  ]) assert.throws(() => decodeBody(3, malformed, registry), DecodeError);
  for (const invalid of [
    [], [first], [...outputs, { recipient: id(400), amount: 1n }], [first, first], [last, first],
    [first, { ...last, recipient: new Uint8Array(47) }], [first, { ...last, amount: 0n }], [first, { ...last, amount: U128_MAX }],
  ]) assert.throws(() => encodeBody({ ...body, outputs: invalid }), RangeError);
  assert.throws(() => checkBatchOutputs(outputs, last.recipient), /sender/);
  assert.equal(checkBatchOutputs(outputs), 528n);
});

test('a batch pays for each account write and creation, one wire and one verification pair', () => {
  const weight = { bytes: 21778, suite: QC_SUITE_1, body, sender: id(0), recipientIsNew: false };
  assert.equal(writtenAccountsOf(body, weight.sender), 33);
  assert.equal(txFee(params, { ...weight, newRecipientCount: 0 }), 2_077_780n);
  assert.equal(txFee(params, { ...weight, recipientIsNew: true, newRecipientCount: 32 }), 18_077_780n);
  for (const newRecipientCount of [undefined, -1, 0.5, NaN, 33]) {
    assert.throws(() => txFee(params, { ...weight, newRecipientCount }), /new recipient count/);
  }
});

async function example() {
  const f = await getFixture();
  const sender = fixtureIds(f).alice;
  const context = blockCtx(f, 1n, 1n, { params });
  const policy = policyOf(f.alice);
  const state = new LedgerState();
  putAccount(state, accountOf(sender, null));
  putAccount(state, accountOf(first.recipient, null, { balance: 7n }));
  withBalancedSupply(state);
  const sign = async (encodedBody: Bytes, reveal: boolean) => {
    const m = encodeM({
      accountId: sender, chainId: f.chainId, policyEpoch: 0, policyHash: policyHash(policy),
      sequence: reveal ? 0n : 1n, expiryHeight: 100n, maxFee: 20_000_000n, txType: TX_TYPE.TRANSFER_BATCH,
    }, encodedBody);
    const pair = await suiteSign(context.backend, QC_SUITE_1, f.alice, m, CTX.tx);
    return encodeTx(m, { ...pair, suiteId: QC_SUITE_1.id, reveal: reveal ? policy : null });
  };
  return { sender, state, context, sign, initial: await sign(encodeBody(body), true), next: await sign(encodeBody(body), false) };
}
let fixture: ReturnType<typeof example> | undefined;
const setup = () => fixture ??= example();

async function rejectUnchanged(state: LedgerState, ctx: BlockContext, tx: Bytes, code: ErrorCode) {
  const before = state.clone();
  const applied = await applyTx(state, ctx, tx);
  assert.equal(applied.result.code, code);
  assert.equal(applied.result.fee, 0n);
  assert.deepEqual(applied.events, []);
  assert.deepEqual(applied.createdAccounts, []);
  assert.deepEqual(state, before);
}

test('real batches reveal once, execute atomically, trace every payment and replay identically on Noble', async () => {
  const { state, sender, context, initial, next } = await setup();
  assert.equal(initial.length, 23_780);
  assert.equal(next.length, 21_778);
  const run = beginBlock(state, context);
  const a = await applyTx(run.state, context, initial);
  assert.ok(a.validation.ok);
  assert.equal(a.validation.newRecipientCount, 31);
  assert.equal(a.result.fee, 17_597_800n);
  assert.equal(a.createdAccount, null);
  assert.deepEqual(a.createdAccounts, outputs.slice(1).map(o => o.recipient));
  assert.equal(a.events.filter(e => e.kind === 'POLICY_REVEALED').length, 1);
  assert.deepEqual(a.events.filter(e => e.kind === 'TRANSFER').map(e => e.data), outputs.map(o => ({
    txId: hex(a.result.txId), from: hex(sender), to: hex(o.recipient), amount: String(o.amount),
  })));
  recordTx(run, a);
  const b = await applyTx(run.state, context, next);
  assert.equal(b.result.fee, 2_077_780n);
  recordTx(run, b);
  assert.deepEqual(run.trace.createdAccounts, a.createdAccounts);
  assert.equal(run.trace.fees, a.result.fee + b.result.fee);
  const out = endBlock(run, context);
  assert.equal(out.state.account(sender)!.sequence, 2n);
  assert.equal(out.state.account(sender)!.balance, state.account(sender)!.balance - run.trace.fees - 1056n);
  assert.equal(out.state.globals.feePool, run.trace.fees);
  for (const { recipient, amount } of outputs) {
    assert.equal(out.state.account(recipient)!.balance, (state.account(recipient)?.balance ?? 0n) + 2n * amount);
  }
  assert.deepEqual(out.invariants.violations, []);
  await rejectUnchanged(out.state, context, next, 'E_SEQ');
  const replay = await executeBlock(state, { ...context, backend: createNobleBackend() }, [initial, next]);
  assert.deepEqual(replay, out);
});

test('legacy replay treats 0x0003 as opaque even for malformed and oversized batch bodies', async () => {
  const { state, context, initial } = await setup();
  const legacy = { ...context, params: DEFAULT_PARAMS };
  const { header, witness } = decodeTx(initial, registry);
  for (const body of [new Uint8Array(1), new Uint8Array(6_000)]) {
    const wire = encodeTx(encodeM(header, body), witness);
    await rejectUnchanged(state, legacy, wire, 'E_TYPE');
    await rejectUnchanged(state, context, wire, body.length === 1 ? 'E_DECODE' : 'E_SIZE');
  }
});

test('a warm signature cache cannot bypass opt-in, fee, balance, overflow or either signature check', async () => {
  const { state, sender, context, initial } = await setup();
  const ctx = { ...context, sigCache: new SigCache() };
  assert.equal((await applyTx(state.clone(), ctx, initial)).result.code, 'OK');
  await rejectUnchanged(state, { ...ctx, params: DEFAULT_PARAMS }, initial, 'E_TYPE');
  await rejectUnchanged(state, { ...ctx, chainId: id(12) }, initial, 'E_CHAIN');
  await rejectUnchanged(state, { ...ctx, params: { ...params, basePrice: 2n } }, initial, 'E_FEE');
  const poor = state.clone();
  poor.account(sender)!.balance = 17_597_800n + 527n;
  await rejectUnchanged(poor, ctx, initial, 'E_BALANCE');
  const feeOverflow = state.clone();
  feeOverflow.globals.feePool = U128_MAX;
  await rejectUnchanged(feeOverflow, ctx, initial, 'E_OVERFLOW');
  const exhausted = state.clone();
  exhausted.account(sender)!.sequence = U64_MAX;
  const tx = decodeTx(initial, registry);
  const terminal = encodeTx(encodeM({ ...tx.header, sequence: U64_MAX }, encodeBody(body)), tx.witness);
  await rejectUnchanged(exhausted, ctx, terminal, 'E_SEQ');
  const full = state.clone();
  putAccount(full, accountOf(last.recipient, null, { balance: U128_MAX }));
  await rejectUnchanged(full, ctx, initial, 'E_OVERFLOW');
  for (const [offset, code] of [[tx.m.length + 2, 'E_SIG_A'], [tx.m.length + 2 + tx.witness.sigA.length, 'E_SIG_B']] as const) {
    const changed = initial.slice();
    changed[offset] ^= 1;
    await rejectUnchanged(state, ctx, changed, code);
  }
  const changed = initial.slice();
  changed[tx.m.length - 1] ^= 1;
  await rejectUnchanged(state, ctx, changed, 'E_SIG_A');
  for (const [algo, publicKey, sig] of [
    [QC_SUITE_1.algoA, tx.witness.reveal!.pkA, tx.witness.sigA],
    [QC_SUITE_1.algoB, tx.witness.reveal!.pkB, tx.witness.sigB],
  ] as const) assert.equal(await ctx.backend.verify(algo, publicKey, changed.slice(0, tx.m.length), ascii(CTX.tx), sig), false);
  const oversized = concat(initial, new Uint8Array(MAX_TRANSFER_BYTES + 1 - initial.length));
  const size = staticCheck(oversized, registry, ctx.chainId);
  assert.ok(!size.ok && size.code === 'E_SIZE');
});

test('single transfers and batches consume one shared sequence and pay for each creation once', async () => {
  const f = await getFixture();
  const { state, sender, context, initial, next } = await setup();
  const out = await executeBlock(state, context, [initial, f.transferSeq1, next]);
  assert.deepEqual(out.txResults.map(r => r.code), ['OK', 'OK', 'E_SEQ']);
  assert.equal(out.state.account(sender)!.sequence, 2n);
  assert.deepEqual(out.invariants.violations, []);
  const after = await executeBlock(state, context, [f.transferSeq0Reveal, next]);
  assert.deepEqual(after.txResults.map(r => r.code), ['OK', 'OK']);
  assert.equal(after.txResults[1]!.fee, 17_577_780n);
  assert.deepEqual(after.invariants.violations, []);
});

test('the transfer wire cap also bounds the larger devnet-only T2 reveal before signatures', async () => {
  const f = await getFixture();
  const { header, witness } = decodeTx(f.tx.carolTransfer, registry);
  const make = (n: number) => encodeTx(
    encodeM({ ...header, txType: TX_TYPE.TRANSFER_BATCH }, encodeBody({ ...body, outputs: outputs.slice(0, n) })),
    { ...witness, reveal: policyOf(f.carol) },
  );
  assert.equal(make(13).length, 24_522);
  assert.equal(make(14).length, 24_586);
  assert.ok(staticCheck(make(13), registry, f.chainId).ok);
  const oversize = staticCheck(make(14), registry, f.chainId);
  assert.ok(!oversize.ok && oversize.code === 'E_SIZE');
});

test('a signed zero amount or self-payment and a total above u128 all leave the ledger unchanged', async () => {
  const { state, sender, context, initial, sign } = await setup();
  const zero = encodeBody(body);
  zero.fill(0, zero.length - 16);
  const zeroLast = await sign(zero, true);
  await rejectUnchanged(state, context, zeroLast, 'E_BODY');
  // An overflow at the first recipient must not mask the later body error (K3).
  const full = state.clone();
  full.account(first.recipient)!.balance = U128_MAX;
  await rejectUnchanged(full, context, zeroLast, 'E_BODY');
  const self = [first, { recipient: sender, amount: 1n }].sort((a, b) => hex(a.recipient) < hex(b.recipient) ? -1 : 1);
  await rejectUnchanged(state, context, await sign(encodeBody({ ...body, outputs: self }), true), 'E_BODY');
  const high = initial.slice();
  high.fill(255, HEADER_LEN + 2 + 48, HEADER_LEN + 2 + 64);
  await rejectUnchanged(state, context, high, 'E_OVERFLOW');
});

test('all 33 recipient creation counts reconcile the signed fee, exact debit and every credit', async () => {
  const { sender, context, initial } = await setup();
  const sum = outputs.reduce((total, o) => total + o.amount, 0n);
  // Fixed oracle for the default first-spend fee, independent of txWeight.
  for (let created = 0; created <= outputs.length; created++) {
    const state = new LedgerState();
    const fee = 2_097_800n + 500_000n * BigInt(created);
    putAccount(state, accountOf(sender, null, { balance: sum + fee }));
    for (const o of outputs.slice(created)) {
      putAccount(state, accountOf(o.recipient, null, { balance: (1n << 86n) + o.amount }));
    }
    state.globals.reserve = 123n;
    state.globals.feePool = 1n << 83n;
    withBalancedSupply(state);
    const out = await executeBlock(state, context, [initial]);
    assert.equal(out.txResults[0]!.code, 'OK');
    assert.equal(out.txResults[0]!.fee, fee);
    assert.equal(out.state.account(sender)!.balance, 0n);
    assert.equal(out.state.account(sender)!.sequence, 1n);
    assert.equal(out.state.globals.feePool, (1n << 83n) + fee);
    assert.equal(out.state.globals.reserve, 123n);
    assert.equal(out.state.supplyLeft(), state.globals.genesisSupply);
    assert.deepEqual(out.invariants.violations, []);
    for (const { recipient, amount } of outputs) {
      assert.equal(out.state.account(recipient)!.balance, (state.account(recipient)?.balance ?? 0n) + amount);
    }
    state.account(sender)!.balance -= 1n;
    state.globals.reserve += 1n;
    await rejectUnchanged(state, context, initial, 'E_BALANCE');
  }
});
