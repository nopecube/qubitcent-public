import { checkBatchOutputs, encodeM, encodeBody, equal, QC_SUITE_1, txFee, TX_TYPE, policyHash } from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import type { TxBody } from '@qubitcent/core';
import type { TxHeader } from '@qubitcent/core';
import type { ChainParams } from '@qubitcent/core';

const typeCode: Record<TxBody['type'], number> = {
  TRANSFER_BATCH: TX_TYPE.TRANSFER_BATCH,
  TRANSFER: TX_TYPE.TRANSFER, POLICY_ROTATE: TX_TYPE.POLICY_ROTATE, VALIDATOR_CREATE: TX_TYPE.VALIDATOR_CREATE,
  VALIDATOR_BOND: TX_TYPE.VALIDATOR_BOND, VALIDATOR_UNBOND: TX_TYPE.VALIDATOR_UNBOND,
  VALIDATOR_ROTATE_KEY: TX_TYPE.VALIDATOR_ROTATE_KEY, UNKNOWN: 0xffff,
};
export interface BuildTxOptions { chainId: Bytes; accountId: Bytes; policy: { suiteId: number; pkA: Bytes; pkB: Bytes }; epoch: number; sequence: bigint; expiryHeight: bigint; maxFee: bigint; body: TxBody; }
export function buildTx(o: BuildTxOptions): { m: Bytes; header: TxHeader } {
  if (o.body.type === 'TRANSFER_BATCH') checkBatchOutputs(o.body.outputs, o.accountId);
  const bodyBytes = encodeBody(o.body);
  const hash = policyHash(o.policy);
  const m = encodeM({ chainId: o.chainId, txType: typeCode[o.body.type], accountId: o.accountId, policyEpoch: o.epoch, policyHash: hash, sequence: o.sequence, expiryHeight: o.expiryHeight, maxFee: o.maxFee }, bodyBytes);
  return { m, header: { magic: new Uint8Array([81,67,84,49]), formatVersion: 1, chainId: o.chainId, txType: typeCode[o.body.type], accountId: o.accountId, policyEpoch: o.epoch, policyHash: hash, sequence: o.sequence, expiryHeight: o.expiryHeight, maxFee: o.maxFee } };
}

// The suite package includes its two-byte id. The witness adds one flag and optionally P0.
function transferWeightInput(options: BuildTxOptions, revealPolicy: boolean) {
  if (options.policy.suiteId !== QC_SUITE_1.id) throw new TypeError('transfer fee bounds support QC-SUITE-1 only');
  const { m } = buildTx(options);
  const bytes = m.length + QC_SUITE_1.sigPackageLen + 1 + (revealPolicy ? QC_SUITE_1.policyLen : 0);
  return { bytes, suite: QC_SUITE_1, body: options.body, sender: options.accountId, recipientIsNew: false };
}

/** Computes transfer fee bounds using the exact QC-SUITE-1 wire length without creating signatures. */
export function transferFeeBounds(params: ChainParams, options: BuildTxOptions, revealPolicy: boolean): { existing: bigint; newRecipient: bigint } {
  if (options.body.type !== 'TRANSFER') throw new TypeError('transfer fee bounds require a TRANSFER body');
  const weight = transferWeightInput(options, revealPolicy);
  const selfTransfer = equal(options.accountId, options.body.recipient);
  return {
    existing: txFee(params, weight),
    newRecipient: txFee(params, { ...weight, recipientIsNew: !selfTransfer }),
  };
}

/** Lower and upper bounds for one batch. The ledger charges wNew for each actual creation. */
export function batchTransferFeeBounds(params: ChainParams, options: BuildTxOptions, revealPolicy: boolean): { existing: bigint; allNew: bigint } {
  if (params.batchTransfers !== 1) throw new Error('BATCH_DISABLED');
  if (options.body.type !== 'TRANSFER_BATCH') throw new TypeError('batch fee bounds require a TRANSFER_BATCH body');
  const weight = transferWeightInput(options, revealPolicy);
  return {
    existing: txFee(params, { ...weight, newRecipientCount: 0 }),
    allNew: txFee(params, { ...weight, recipientIsNew: true, newRecipientCount: options.body.outputs.length }),
  };
}
