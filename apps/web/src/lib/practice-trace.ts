import { genesisValidatorQuorum } from '@qubitcent/core/quorum';
import { practiceBytes, practiceFee } from './practice.ts';
import type { PracticeQuote } from './practice.ts';
import type { ProofEvent } from './practice-proof.ts';

export const voters = [1, 2, 4, 8];
export const required = genesisValidatorQuorum(voters.map(() => ({ power: 1n }))).minimumCommitKeys;
export const countVotes = (votes: number) => voters.filter(bit => (bit & votes) !== 0).length;

export interface Trace {
  encoded?: Extract<ProofEvent, { type: 'encoded' }>;
  signed?: Extract<ProofEvent, { type: 'signed' }>;
  verified?: Extract<ProofEvent, { type: 'verified' }>;
  error?: boolean;
}

// A partial response, stale quote or out-of-order event cannot advance the model.
export function recordProof(trace: Trace, event: ProofEvent, quote: PracticeQuote): Trace {
  if (trace.error || trace.verified) return trace;
  if (event?.type === 'encoded' && !trace.encoded && event.messageBytes === 256 && /^[0-9a-f]{96}$/.test(event.txId)) {
    return { encoded: event };
  }
  if (event?.type === 'signed' && trace.encoded && !trace.signed && event.sigABytes === 3309 && event.sigBBytes === 16224
    && event.wireBytes === practiceBytes) return { ...trace, signed: event };
  if (event?.type === 'verified' && trace.signed && event.txId === trace.encoded?.txId && /^[0-9a-f]{64}$/.test(event.root)
    && event.after === quote.after && event.credit === quote.amount && event.fee === practiceFee
    && event.after + event.credit + event.fee === quote.before) return { ...trace, verified: event };
  return { error: true };
}

export function nextVoter(trace: Trace, online: number, votes: number): number | undefined {
  if (!trace.verified || trace.error || countVotes(votes) >= required) return;
  return voters.find(bit => (bit & online) !== 0 && (bit & votes) === 0);
}
