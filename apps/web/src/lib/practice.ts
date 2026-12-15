// Quote only. The dedicated worker verifies the actual wire fee before a balance can change.
import { DEFAULT_PARAMS, QC_SUITE_1, txFee } from '@qubitcent/core';
import { parseAmount } from '@qubitcent/wallet';
import { parseDraft } from './wallet-text.ts';
import type { emptyDraft } from './wallet-text.ts';

export const initialBalance = parseAmount('10');
// Fixed-width QCE-1 transfer, two existing accounts, known policy, no reveal.
const sender = new Uint8Array(48);
export const practiceBytes = 192 + 64 + QC_SUITE_1.sigPackageLen + 1;
export const practiceFee = txFee(DEFAULT_PARAMS, {
  bytes: practiceBytes, suite: QC_SUITE_1, sender, recipientIsNew: false,
  body: { type: 'TRANSFER', recipient: new Uint8Array(48).fill(1), amount: 1n },
});

export function practiceQuote(balance: bigint, draft: typeof emptyDraft) {
  if (balance < 0n || balance > initialBalance || draft.raw.length > 32) return null;
  try {
    const amount = parseDraft(draft);
    const total = amount + practiceFee;
    if (amount <= 0n || total > balance) return null;
    return { amount, total, before: balance, after: balance - total };
  } catch { return null; }
}

export type PracticeQuote = NonNullable<ReturnType<typeof practiceQuote>>;
export type PracticeState =
  | { step: 'edit'; balance: bigint }
  | { step: 'review' | 'done'; balance: bigint; quote: PracticeQuote };

export const startPractice: PracticeState = { step: 'edit', balance: initialBalance };
type Action = { type: 'review'; draft: typeof emptyDraft } | { type: 'back' | 'confirm' | 'another' | 'reset' };

export function practiceStep(state: PracticeState, action: Action): PracticeState {
  if (action.type === 'reset') return startPractice;
  if (state.step === 'edit' && action.type === 'review') {
    const quote = practiceQuote(state.balance, action.draft);
    if (quote) return { ...state, step: 'review', quote };
  }
  if (state.step === 'review') {
    if (action.type === 'back') return { step: 'edit', balance: state.balance };
    if (action.type === 'confirm') return { ...state, step: 'done', balance: state.quote.after };
  }
  if (state.step === 'done' && action.type === 'another' && state.balance > practiceFee) {
    return { step: 'edit', balance: state.balance };
  }
  return state;
}
