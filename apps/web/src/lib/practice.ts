// A disposable teaching example. No signing, network, storage or wallet-session dependencies.
import { parseAmount } from '@qubitcent/wallet';
import { parseDraft } from './wallet-text.ts';
import type { emptyDraft } from './wallet-text.ts';

export const initialBalance = parseAmount('10');
export const practiceFee = parseAmount('0.05');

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
