import { confirmationView } from '@qubitcent/qce-b';
import {
  accountIdOf, canonicalJson, chainIdOf, checkBatchOutputs, createNobleBackend, CTX, decodeAddress, decodeTx, equal, fromHex,
  hex, MAX_BATCH_OUTPUTS, paramsFromJson, paramsToJson, policyEquals, policyHash, QC_SUITE_1, registryForProfile,
  suiteVerify, txIdOf, U64_MAX, U128_MAX,
} from '@qubitcent/core';
import type { NetworkInfo } from '@qubitcent/qce-b';
import type { Bytes, ChainParams, Genesis, Policy } from '@qubitcent/core';
import { batchTransferFeeBounds, buildTx } from './builder.ts';
import type { BuildTxOptions } from './builder.ts';

export interface TransferReviewInput {
  m: Bytes;
  recipient: string;
  amount: bigint;
  maxFee: bigint;
  network: NetworkInfo;
  /** Pin the independently established profile. An omitted profile only permits QC-SUITE-1. */
  networkProfile?: 'testnet' | 'devnet';
  /** Only for a devnet account initialized with a registered policy at sequence zero. */
  knownPolicy?: Policy;
}
export interface TransferReview {
  m: Bytes; network: string; typeName: 'TRANSFER'; recipient: string; amount: bigint; maxFee: bigint;
  expiryHeight: bigint; digest: string; txIdHex: string; accountIdHex: string; sequence: bigint;
}
const reviewedTransfers = new WeakMap<TransferReview, {
  profile: 'testnet' | 'devnet';
  initialPolicy?: { hash: Bytes; suiteId: number };
}>();

export function reviewTransfer(input: TransferReviewInput): TransferReview {
  const { networkProfile: profile = 'testnet', knownPolicy } = input;
  if ((profile !== 'testnet' && profile !== 'devnet') || (profile === 'devnet' && input.network.hrp !== 'tqc') ||
      (knownPolicy && profile !== 'devnet')) throw new Error('QCE_B_WRONG_NETWORK');
  const m = new Uint8Array(input.m);
  const view = confirmationView(m, input.network);
  if ('error' in view) throw new Error(`QCE_B_${view.error}`);
  // QCE-B can display a complete wire transaction. The signer needs exactly its unsigned M.
  if (view.typeName !== 'TRANSFER' || !view.accountIdHex || !view.sequence || view.txIdHex !== hex(txIdOf(m)) ||
      view.recipient !== input.recipient.toLowerCase() || view.amount !== input.amount.toString() ||
      view.maxFee !== input.maxFee.toString()) throw new Error('QCE_B_FIELD_MISMATCH');
  decodeAddress(input.recipient, input.network.hrp);
  const amount = BigInt(view.amount);
  const maxFee = BigInt(view.maxFee);
  const sequence = BigInt(view.sequence);
  const expiryHeight = BigInt(view.expiryHeight);
  if (amount === 0n || amount + maxFee > U128_MAX || sequence === U64_MAX || expiryHeight === 0n) {
    throw new RangeError('TRANSFER_RANGE');
  }
  const review: TransferReview = Object.freeze({
    m, network: view.network, typeName: 'TRANSFER', recipient: view.recipient, amount, maxFee, expiryHeight,
    digest: view.digest, txIdHex: view.txIdHex, accountIdHex: view.accountIdHex, sequence,
  });
  if (knownPolicy && (sequence !== 0n ||
      hex(accountIdOf(fromHex(input.network.chainIdHex), knownPolicy)) !== review.accountIdHex)) {
    throw new Error('TRANSFER_POLICY_MISMATCH');
  }
  reviewedTransfers.set(review, {
    profile, initialPolicy: knownPolicy && { hash: policyHash(knownPolicy), suiteId: knownPolicy.suiteId },
  });
  return review;
}

export interface BatchTransferOptions extends Omit<BuildTxOptions, 'body'> {
  /** Supply the independently pinned genesis and sender state, as for a single payment. */
  genesis: Genesis;
  network: NetworkInfo;
  revealPolicy: boolean;
  outputs: readonly { recipient: string; amount: bigint }[];
}

export interface BatchTransferReview {
  readonly typeName: 'TRANSFER_BATCH';
  readonly network: string;
  readonly chainIdHex: string;
  readonly accountIdHex: string;
  readonly sequence: bigint;
  readonly expiryHeight: bigint;
  readonly outputs: readonly Readonly<{ recipient: string; amount: bigint }>[];
  readonly total: bigint;
  readonly maxFee: bigint;
  readonly fees: Readonly<{ existing: bigint; allNew: bigint }>;
  readonly m: Bytes;
  readonly txIdHex: string;
  readonly digest: string;
}

// A plain object or a copy with substituted display fields cannot authorize a batch.
// Retain only the public verification data for the lifetime of the review.
const reviewedBatches = new WeakMap<BatchTransferReview, (m: Bytes, wire: Bytes) => Promise<void>>();

function batchReview(params: ChainParams, options: BatchTransferOptions, message?: Bytes): BatchTransferReview {
  const { genesis, network, accountId, chainId, epoch, sequence, expiryHeight, maxFee, revealPolicy } = options;
  if (params.batchTransfers !== 1 || genesis.params.batchTransfers !== 1) throw new Error('BATCH_DISABLED');
  if ((genesis.networkProfile !== 'devnet' && genesis.networkProfile !== 'testnet') ||
      genesis.addressHrp !== 'tqc' || network.hrp !== 'tqc' || genesis.chainName !== network.name ||
      network.chainIdHex !== hex(chainId) || !equal(chainIdOf(genesis), chainId)) throw new Error('QCE_B_WRONG_NETWORK');
  const pinned = paramsFromJson(genesis.params);
  if (canonicalJson(paramsToJson(params)) !== canonicalJson(paramsToJson(pinned))) throw new Error('BATCH_PARAMS_MISMATCH');
  if (sequence === U64_MAX || expiryHeight === 0n) throw new RangeError('BATCH_SEQUENCE_OR_EXPIRY');
  const policy = { suiteId: options.policy.suiteId, pkA: new Uint8Array(options.policy.pkA), pkB: new Uint8Array(options.policy.pkB) };
  if (revealPolicy !== (sequence === 0n) || BigInt(epoch) > sequence ||
      (epoch === 0 && !equal(accountIdOf(chainId, policy), accountId))) {
    throw new Error('BATCH_REVEAL_MISMATCH');
  }
  if (options.outputs.length < 2 || options.outputs.length > MAX_BATCH_OUTPUTS) throw new RangeError('invalid batch count');
  // Sort address/amount pairs by decoded account id. Never merge or silently drop a payment.
  const entries = options.outputs.map(({ recipient, amount }) => {
    const id = decodeAddress(recipient, network.hrp);
    return { address: recipient.toLowerCase(), id: hex(id), output: { recipient: id, amount } };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const outputs = entries.map(entry => entry.output);
  const total = checkBatchOutputs(outputs, accountId);
  const build: BuildTxOptions = {
    accountId, chainId, policy, epoch, sequence, expiryHeight, maxFee, body: { type: 'TRANSFER_BATCH', outputs },
  };
  const fees = batchTransferFeeBounds(pinned, build, revealPolicy);
  if (maxFee < fees.existing || total + maxFee > U128_MAX) throw new RangeError('BATCH_FEE_RANGE');
  const expected = buildTx(build).m;
  if (message !== undefined && message.length !== expected.length) throw new Error('QCE_B_FIELD_MISMATCH');
  const m = message === undefined ? expected : new Uint8Array(message);
  const view = confirmationView(m, network);
  if ('error' in view) throw new Error('QCE_B_' + view.error);
  if (view.typeName !== 'TRANSFER_BATCH' || !view.outputs || view.outputs.length !== entries.length ||
      view.outputs.some((o, i) => o.recipient !== entries[i].address || o.amount !== entries[i].output.amount.toString()) ||
      view.total !== total.toString() || view.maxFee !== maxFee.toString() || view.expiryHeight !== expiryHeight.toString() ||
      view.accountIdHex !== hex(accountId) || view.sequence !== sequence.toString() ||
      view.txIdHex !== hex(txIdOf(m)) || !equal(m, expected)) {
    throw new Error('QCE_B_FIELD_MISMATCH');
  }
  const review: BatchTransferReview = Object.freeze({
    typeName: 'TRANSFER_BATCH', network: view.network, chainIdHex: hex(chainId), accountIdHex: view.accountIdHex,
    sequence: BigInt(view.sequence), expiryHeight: BigInt(view.expiryHeight), txIdHex: view.txIdHex, digest: view.digest,
    outputs: Object.freeze(view.outputs.map(o => Object.freeze({ recipient: o.recipient, amount: BigInt(o.amount) }))),
    total: BigInt(view.total), maxFee: BigInt(view.maxFee), fees: Object.freeze(fees), m,
  });
  reviewedBatches.set(review, async (approved, wire) => {
    // Use only the approved suite, even if a devnet also supports an experimental policy.
    const signed = decodeTx(wire, registryForProfile('testnet'));
    const { suiteId, reveal, sigA, sigB } = signed.witness;
    if (suiteId !== QC_SUITE_1.id || !equal(signed.m, approved) ||
        (revealPolicy ? !reveal || !policyEquals(reveal, policy) : reveal !== null)) {
      throw new Error('BATCH_SIGNER_MISMATCH');
    }
    const result = await suiteVerify(createNobleBackend(), QC_SUITE_1, policy.pkA, policy.pkB, approved, CTX.tx, sigA, sigB);
    if (result !== 'OK') throw new Error('BATCH_SIGNER_' + result);
  });
  return review;
}

/** Review all outputs, total, fee ceiling and expiry before confirming one atomic payment. */
export function prepareBatchTransfer(params: ChainParams, options: BatchTransferOptions): BatchTransferReview {
  return batchReview(params, options);
}

/** Require an externally supplied unsigned message to match the complete intended payment. */
export function reviewBatchTransfer(params: ChainParams, options: BatchTransferOptions, m: Bytes): BatchTransferReview {
  return batchReview(params, options, m);
}

export interface SendLock { request<T>(name: string, callback: () => Promise<T>): Promise<T>; }
export function requireMatchingTxId<T extends Record<string, unknown>>(expectedTxIdHex: string, acknowledgement: T): T {
  if (!/^[a-f0-9]{96}$/.test(expectedTxIdHex) || acknowledgement.txIdHex !== expectedTxIdHex) throw new Error('TX_ID_MISMATCH');
  return acknowledgement;
}
export async function confirmAndBroadcast<T>(o: {
  review: TransferReview | BatchTransferReview; confirmed: boolean; accountIdHex: string;
  sign(m: Bytes): Promise<Bytes>; broadcast(tx: Bytes): Promise<T>; lock: SendLock | null; recheck?: () => Promise<void>;
}): Promise<{ status: 'cancelled' } | { status: 'sent'; result: T }> {
  if (o.confirmed !== true) return { status: 'cancelled' };
  if (!o.lock) throw new Error('SEND_LOCK_UNAVAILABLE');
  // Snapshot before any asynchronous wait so a caller cannot swap the reviewed bytes mid-flow.
  const m = new Uint8Array(o.review.m);
  if (hex(txIdOf(m)) !== o.review.txIdHex) throw new Error('REVIEW_BYTES_CHANGED');
  const transfer = o.review.typeName === 'TRANSFER' ? reviewedTransfers.get(o.review) : undefined;
  const verifyBatch = o.review.typeName === 'TRANSFER_BATCH' ? reviewedBatches.get(o.review) : undefined;
  if (o.review.typeName === 'TRANSFER_BATCH') {
    if (!verifyBatch || o.accountIdHex !== o.review.accountIdHex) throw new Error('BATCH_REVIEW_REQUIRED');
  } else if (!transfer || o.accountIdHex !== o.review.accountIdHex) {
    throw new Error('TRANSFER_REVIEW_REQUIRED');
  }
  return o.lock.request(`qc-send:${o.accountIdHex}`, async () => {
    await o.recheck?.();
    const tx = new Uint8Array(await o.sign(new Uint8Array(m)));
    if (verifyBatch) await verifyBatch(m, tx);
    else if (transfer) {
      // signTx checks both signatures inside the worker. Check the returned envelope before submitting it.
      let signed;
      try { signed = decodeTx(tx, registryForProfile(transfer.profile)); }
      catch { throw new Error('TRANSFER_SIGNER_MISMATCH'); }
      const { header, witness: { reveal, suiteId } } = signed;
      const initial = transfer.initialPolicy;
      const requiresReveal = header.sequence === 0n && !initial;
      if (!equal(signed.m, m) || requiresReveal !== (reveal !== null) ||
          (initial && (header.policyEpoch !== 0 || initial.suiteId !== suiteId || !equal(initial.hash, header.policyHash))) ||
          (reveal && (header.policyEpoch !== 0 || reveal.suiteId !== suiteId ||
            !equal(policyHash(reveal), header.policyHash) || !equal(accountIdOf(header.chainId, reveal), header.accountId)))) {
        throw new Error('TRANSFER_SIGNER_MISMATCH');
      }
    } else throw new Error('TRANSFER_REVIEW_REQUIRED');
    await o.recheck?.();
    const result = await o.broadcast(tx);
    return { status: 'sent', result };
  });
}
