import type { Bytes } from './bytes.ts';
import { equal } from './bytes.ts';
import type { Suite } from './crypto/suites.ts';
import type { ChainParams } from './params.ts';
import type { TxBody } from './tx/bodies.ts';

export interface WeightInput {
  /** Wire length of the whole transaction (M || W). */
  bytes: number;
  /** The witness suite; its verify weight is counted once (PoP signatures and target suite add nothing). */
  suite: Suite;
  body: TxBody;
  sender: Bytes;
  recipientIsNew: boolean;
  /** Required for a batch. Every new recipient incurs wNew in addition to its write. */
  newRecipientCount?: number;
}

/** Distinct `acct/` leaves written. A canonical batch has no self-payments or repeated ids. */
export function writtenAccountsOf(body: TxBody, sender: Bytes): number {
  if (body.type === 'TRANSFER_BATCH') return 1 + body.outputs.length;
  if (body.type === 'TRANSFER' && !equal(body.recipient, sender)) return 2;
  return 1;
}

export function txWeight(p: ChainParams, w: WeightInput): bigint {
  let created = w.recipientIsNew ? 1 : 0;
  if (w.body.type === 'TRANSFER_BATCH') {
    const count = w.newRecipientCount;
    if (count === undefined || !Number.isSafeInteger(count) || count < 0 || count > w.body.outputs.length) {
      throw new RangeError('invalid batch new recipient count');
    }
    created = count;
  }
  return p.wBase + p.wByte * BigInt(w.bytes) + w.suite.verifyWeight + p.wNew * BigInt(created)
    + p.wWrite * BigInt(writtenAccountsOf(w.body, w.sender));
}

export function txFee(p: ChainParams, w: WeightInput): bigint {
  return txWeight(p, w) * p.basePrice;
}
