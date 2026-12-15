/** node scripts/signature-cost.ts — synthetic devnet payments, temporary block files only. */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import {
  accountIdOf, activeSet, appHashOf, ascii, BLOCK_ID_FLAG, consKeyOf, consSign, CTX, decodeTx, DEFAULT_PARAMS,
  encodeBlock, encodeBody, encodeM, encodeTx, executeBlock, headerHash, txRoot, validatorAddress,
  ValidatorSet, verifyCommit, voteSignBytes, VOTE_TYPE, type Commit,
  fullValidatorCertificateBlockBytes, hex, LedgerState, policyHash, QC_SUITE_1, registryForProfile,
  sha3_384, suiteKeygen, suiteSign, TX_TYPE, type BlockContext, type DecodedTx, type TransferOutput,
} from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { BlockStore } from '@qubitcent/node';
import { fixtureHeader1, putValidator, validatorOf, withBalancedSupply } from '../packages/core/test/fixtures.ts';

const suite = QC_SUITE_1;
const backend = createOpensslBackend();
const keys = await suiteKeygen(backend, suite);
const policy = { suiteId: suite.id, pkA: keys.a.publicKey, pkB: keys.b.publicKey };
const chainId = sha3_384(ascii('qubitcent/signature-cost/devnet/1'));
const sender = accountIdOf(chainId, policy);
const context: BlockContext = {
  chainId, backend, registry: registryForProfile('devnet'), params: { ...DEFAULT_PARAMS, batchTransfers: 1 },
  height: 1n, timeMs: 1n, lastCommit: [], misbehavior: [],
};
const payments: TransferOutput[] = Array.from({ length: 32 }, (_, i) => ({
  recipient: new Uint8Array(48).fill(i + 1), amount: BigInt(i + 1),
}));
let verifiedPairs = 0;

async function sign(outputs: TransferOutput[], sequence: bigint): Promise<DecodedTx> {
  const body = outputs.length === 1
    ? { type: 'TRANSFER' as const, ...outputs[0]! }
    : { type: 'TRANSFER_BATCH' as const, outputs };
  const m = encodeM({
    accountId: sender, chainId, txType: TX_TYPE[body.type], policyEpoch: 0, policyHash: policyHash(policy),
    sequence, expiryHeight: 100n, maxFee: 20_000_000n,
  }, encodeBody(body));
  const pair = await suiteSign(backend, suite, keys, m, CTX.tx);
  const wire = encodeTx(m, { suiteId: suite.id, ...pair, reveal: sequence === 0n ? policy : null });
  const tx = decodeTx(wire, context.registry);
  const changed = tx.m.slice();
  changed[changed.length - 1] ^= 0x80;
  // Verify each half directly so a failure in the first cannot mask acceptance by the second.
  for (const [algo, pk, sig] of [
    [suite.algoA, policy.pkA, tx.witness.sigA], [suite.algoB, policy.pkB, tx.witness.sigB],
  ] as const) {
    assert.ok(await backend.verify(algo, pk, tx.m, ascii(CTX.tx), sig));
    assert.equal(await backend.verify(algo, pk, changed, ascii(CTX.tx), sig), false);
  }
  verifiedPairs++;
  return tx;
}

function initialState(txs: DecodedTx[], outputs: TransferOutput[], create: boolean) {
  const state = new LedgerState();
  const first = txs[0]!.witness.reveal !== null;
  const account = { policyEpoch: 0, createdHeight: 0n };
  state.accounts.set(hex(sender), {
    ...account, id: sender, balance: 10n ** 12n, sequence: first ? 0n : 1n, policy: first ? null : policy,
  });
  if (!create) for (const { recipient: id } of outputs) {
    state.accounts.set(hex(id), { ...account, id, balance: 1n, sequence: 0n, policy: null });
  }
  return withBalancedSupply(state);
}

async function paid(txs: DecodedTx[], outputs: TransferOutput[], create: boolean) {
  const state = initialState(txs, outputs, create);
  const result = await executeBlock(state, context, txs.map(tx => tx.bytes));
  for (const tx of result.txResults) assert.equal(tx.code, 'OK');
  assert.equal(result.invariants.violations.length, 0);
  for (const { recipient, amount } of outputs) {
    assert.equal(result.state.accounts.get(hex(recipient))?.balance, amount + (create ? 0n : 1n));
  }
  return Number(result.state.globals.feePool);
}

// Same synthetic H1 setup and powers per case. Fresh disposable validators ensure no key
// signs two different blocks at the same height and round. No prior commit or evidence.
async function storedBytes(transactions: DecodedTx[]) {
  const signers = await Promise.all(Array.from({ length: 4 }, () => suiteKeygen(backend, suite)));
  const dir = await mkdtemp(join(process.cwd(), '.signature-cost-'));
  try {
    const state = initialState(transactions, payments, false);
    const byAddress = new Map(signers.map((key, i) => {
      const consKey = consKeyOf(key);
      putValidator(state, validatorOf(sha3_384(ascii('operator-' + i)), consKey));
      return [hex(validatorAddress(consKey)), key];
    }));
    withBalancedSupply(state);
    const validators = new ValidatorSet(activeSet(state, context.params).map(({ consKey, power }) => ({
      address: validatorAddress(consKey), consKey, power, priority: 0n,
    })));
    assert.equal(validators.validators.length, 4);
    const txs = transactions.map(tx => tx.bytes);
    const header = {
      ...fixtureHeader1(chainId), timeMs: context.timeMs, dataHash: txRoot(txs), appHash: appHashOf(state),
      validatorsHash: validators.hash(), nextValidatorsHash: validators.hash(), proposerAddress: validators.proposer().address,
    };
    const block = { header, txs, evidence: [], lastCommit: null };
    const result = await executeBlock(state, context, txs);
    for (const tx of result.txResults) assert.equal(tx.code, 'OK');
    assert.equal(result.invariants.violations.length, 0);
    const vote = { height: header.height, round: 0, blockId: headerHash(header) };
    const timestampMs = header.timeMs + 1n;
    const msg = voteSignBytes(chainId, { ...vote, timestampMs, type: VOTE_TYPE.PRECOMMIT });
    const commit: Commit = {
      ...vote,
      signatures: await Promise.all(validators.validators.map(async ({ address }) => ({
        flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: address, timestampMs,
        signature: await consSign(backend, byAddress.get(hex(address))!, msg, CTX.cons),
      }))),
    };
    await new BlockStore(dir).save({
      block, commit, validators, nextValidators: validators,
      results: result.txResults, events: result.events, validatorUpdates: result.validatorUpdates,
    });
    const saved = await new BlockStore(dir).load(header.height);
    assert.ok(saved);
    assert.deepEqual(encodeBlock(saved.block), encodeBlock(block));
    assert.deepEqual(saved.results, result.txResults);
    assert.deepEqual(saved.events, result.events);
    assert.ok((await verifyCommit(backend, chainId, saved.validators, vote.blockId, header.height, saved.commit)).ok);
    // The format 3 record plus the validator set files it refers to: every byte this height adds.
    const sets = await readdir(join(dir, 'sets'));
    assert.equal(sets.length, 1, 'current and next validator membership must share a file');
    assert.match(sets[0]!, /^[0-9a-f]{64}\.bin$/);
    const membershipBytes = (await stat(join(dir, 'sets', sets[0]!))).size;
    const record = await readFile(join(dir, 'block-1.qcb'));
    assert.equal(record.toString('ascii', 0, 4), 'QCB3');
    return { recordBytes: record.length, membershipBytes, total: record.length + membershipBytes };
  } finally {
    for (const signer of signers) {
      signer.a.secretKey.fill(0);
      signer.b.secretKey.fill(0);
    }
    await rm(dir, { recursive: true, force: true });
  }
}

const byteModel = {
  maxBlockBytes: context.params.maxBlockBytes, fullCommitSigners: 64, evidenceCount: 0,
  emptyBlockBytes: fullValidatorCertificateBlockBytes(64), txLengthPrefixBytes: 4,
};
function paymentsPerBlock(tx: DecodedTx, count: number) {
  const room = byteModel.maxBlockBytes - byteModel.emptyBlockBytes;
  return Math.floor(room / (tx.bytes.length + byteModel.txLengthPrefixBytes)) * count;
}

function compression(txs: DecodedTx[]) {
  const raw = Buffer.concat(txs.flatMap(({ witness }) => [witness.sigA, witness.sigB]));
  const gzip = zlib.gzipSync(raw, { level: 9 });
  assert.ok(zlib.gunzipSync(gzip).equals(raw));
  const zstd = typeof zlib.zstdCompressSync === 'function'
    ? zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 } }) : null;
  if (zstd) assert.ok(zlib.zstdDecompressSync(zstd).equals(raw));
  return { pairs: txs.length, rawBytes: raw.length, gzip9Bytes: gzip.length, zstd9Bytes: zstd?.length ?? null };
}

const compare = (singles: number, batch: number) => ({
  singles, batch, saved: singles - batch, savedPercent: Number((100 * (singles - batch) / singles).toFixed(3)),
});
const wireBytes = (txs: DecodedTx[]) => txs.reduce((total, tx) => total + tx.bytes.length, 0);
const dataFee = (bytes: number) => Number(BigInt(bytes) * context.params.wByte * context.params.basePrice);

try {
  const singles = await Promise.all(payments.map((output, i) => sign([output], BigInt(i + 1))));
  const { sigA, sigB } = singles[0]!.witness;
  const pairBytes = sigA.length + sigB.length;
  const cases = [];
  let storage;
  for (const n of [2, 4, 8, 16, 32]) {
    const outputs = payments.slice(0, n);
    const separate = singles.slice(0, n);
    // Pay the last destination first at sequence zero to reuse sequences 1..n-1 without a gap.
    const [batch, revealBatch, revealSingle] = await Promise.all([sign(outputs, 1n), sign(outputs, 0n), sign([outputs[n - 1]!], 0n)]);
    const first = [revealSingle, ...separate.slice(0, -1)];
    assert.equal(batch.witness.sigA.length + batch.witness.sigB.length, pairBytes);
    const fees = async (txs: DecodedTx[], grouped: DecodedTx, create: boolean) =>
      compare(await paid(txs, outputs, create), await paid([grouped], outputs, create));
    if (n === 32) {
      const a = await storedBytes(separate);
      const b = await storedBytes([batch]);
      storage = {
        format: 'QCB3', membershipFilesPerStore: 1,
        recordBytes: compare(a.recordBytes, b.recordBytes),
        membershipBytes: compare(a.membershipBytes, b.membershipBytes),
        fileBytes: compare(a.total, b.total),
      };
    }
    cases.push({
      payments: n, signatureBytes: compare(n * pairBytes, pairBytes), signatureBytesPerBatchPayment: pairBytes / n,
      wireBytes: compare(wireBytes(separate), batch.bytes.length),
      firstSpendWireBytes: compare(wireBytes(first), revealBatch.bytes.length),
      byteFeeComponent: compare(dataFee(wireBytes(separate)), dataFee(batch.bytes.length)),
      feesExisting: await fees(separate, batch, false), feesNew: await fees(separate, batch, true),
      firstSpendFeesExisting: await fees(first, revealBatch, false), firstSpendFeesNew: await fees(first, revealBatch, true),
      byteModelPaymentsPerBlock: { singles: paymentsPerBlock(singles[0]!, 1), batch: paymentsPerBlock(batch, n) },
    });
  }
  assert.ok(storage);
  console.log(JSON.stringify({
    backend: backend.name, suite: suite.name, signatureBytes: { [suite.algoA]: sigA.length, [suite.algoB]: sigB.length },
    verifiedPairs, changedMessageRejectedByBoth: verifiedPairs, signatureCompression: compression(singles),
    blockStore: {
      syntheticHeight: 1, existingRecipients: 32, fullCommitSigners: 4, previousCommit: false,
      evidenceCount: 0, reopenedAndVerified: true, ...storage,
    },
    byteModel, cases,
  }, null, 2));
} finally {
  keys.a.secretKey.fill(0);
  keys.b.secretKey.fill(0);
}
