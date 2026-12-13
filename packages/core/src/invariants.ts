import { hex, U128_MAX } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import type { ErrorCode } from './constants.ts';
import type { SuiteStatus } from './crypto/suites.ts';
import { policyEquals } from './policy.ts';
import type { Policy } from './policy.ts';
import { unbondingOrder } from './state/state.ts';
import type { LedgerState } from './state/state.ts';

/**
 * What execution records about one transaction, failed ones included (design §14, audit-1 F10).
 * The before/after fields are the sender's values around this transaction; a transaction that did
 * not decode has an empty txId and sender, type 'UNKNOWN', and zeros.
 */
export interface TxTrace {
  txId: Bytes;
  /** The body type ('TRANSFER', 'POLICY_ROTATE', ...). */
  type: string;
  sender: Bytes;
  code: 'OK' | ErrorCode;
  /** Signature A passed (validation went past step 11). */
  sigA: boolean;
  /** Signature B passed (validation went past step 12). */
  sigB: boolean;
  /** null for a type without a proof of possession; otherwise validation's PoP result, false unless the transaction is OK. */
  pop: boolean | null;
  /** The witness suite. */
  suiteId: number;
  suiteStatus: SuiteStatus;
  /** The suite of the policy the transaction was checked against (stored or revealed). */
  policySuiteId: number;
  /** The sequence in the transaction header. */
  sequence: bigint;
  seqBefore: bigint;
  seqAfter: bigint;
  epochBefore: number;
  epochAfter: number;
  balanceBefore: bigint;
  balanceAfter: bigint;
  /** The sender's stored policy differs after the transaction (a reveal counts). */
  policyChanged: boolean;
}

/** What execution records about one block. `minted` is always 0 in v0.1 (no block reward). */
export interface ExecTrace {
  txs: TxTrace[];
  minted: bigint;
  burned: bigint;
  slashed: bigint;
  /** Sum of the fees of the OK transactions. */
  fees: bigint;
  createdAccounts: Bytes[];
}

export interface InvariantReport {
  height: bigint;
  /** The invariants evaluated, in the order their violations are listed. */
  checked: string[];
  violations: { id: string; detail: string }[];
}

/** I5 is structural (fixed by a test), I7 is checked by consensus (same AppHash), I9 and I10 live elsewhere. */
const CHECKED = ['I1', 'I2', 'I3', 'I4', 'I6', 'I8'];

const samePolicy = (a: Policy | null, b: Policy | null): boolean => (a === null || b === null ? a === b : policyEquals(a, b));

/** Map entries in key-byte order: the keys are lowercase hex of fixed-length ids. */
const byKey = <T>(m: Map<string, T>): [string, T][] => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Evaluates the runtime invariants from the state before and after a block and the trace execution
 * recorded for it. It only reports: deciding to halt is the caller's.
 */
export function checkInvariants(before: LedgerState, after: LedgerState, trace: ExecTrace): InvariantReport {
  const violations: { id: string; detail: string }[] = [];
  const report = (id: string, detail: string): void => {
    violations.push({ id, detail });
  };
  const accepted = trace.txs.filter((t) => t.code === 'OK');
  const name = (t: TxTrace): string => `tx ${hex(t.txId)}`;

  // I1 and I2 share one ordered account scan. Collect sequence errors until I1 is complete.
  const signedSenders = new Set<string>();
  const nextSequence = new Map<string, bigint>();
  const sequenceErrors: string[] = [];
  for (const t of accepted) {
    const sender = hex(t.sender);
    if (t.sigA && t.sigB) signedSenders.add(sender);
    const expected = nextSequence.get(sender) ?? before.accounts.get(sender)?.sequence ?? 0n;
    if (t.sequence !== expected || t.seqBefore !== expected || t.seqAfter !== expected + 1n) {
      sequenceErrors.push(`${name(t)}: expected ${expected}, header sequence ${t.sequence}, account sequence ${t.seqBefore} -> ${t.seqAfter}`);
    }
    nextSequence.set(sender, t.sequence + 1n);
  }
  const keys = [...new Set([...before.accounts.keys(), ...after.accounts.keys()])].sort();
  for (const k of keys) {
    const b = before.accounts.get(k);
    const a = after.accounts.get(k);
    const [balanceBefore, balanceAfter] = [b?.balance ?? 0n, a?.balance ?? 0n];
    const fell = balanceAfter < balanceBefore;
    const changed = !samePolicy(b?.policy ?? null, a?.policy ?? null) || (b?.policyEpoch ?? 0) !== (a?.policyEpoch ?? 0);
    if ((fell || changed) && !signedSenders.has(k)) {
      const what = [fell ? `balance fell from ${balanceBefore} to ${balanceAfter}` : '', changed ? 'policy changed' : ''];
      report('I1', `account ${k}: ${what.filter((w) => w !== '').join(' and ')} without an OK transaction from it signed with A and B`);
    }
    const expected = nextSequence.get(k) ?? b?.sequence ?? 0n;
    if (a?.sequence !== expected) sequenceErrors.push(`account ${k}: expected final sequence ${expected}, got ${a?.sequence}`);
  }
  for (const detail of sequenceErrors) report('I2', detail);

  // I3: every amount is a u128.
  const inRange = (what: string, n: bigint): void => {
    if (n < 0n || n > U128_MAX) report('I3', `${what} is ${n}, outside 0..2^128-1`);
  };
  for (const k of keys) {
    const a = after.accounts.get(k);
    if (a !== undefined) inRange(`account ${k} balance`, a.balance);
  }
  for (const [k, v] of byKey(after.validators)) inRange(`validator ${k} bond`, v.bond);
  for (const u of [...after.unbonding].sort(unbondingOrder)) {
    inRange(`unbonding ${hex(u.operator)}/${u.completionTimeMs}/${u.seq} amount`, u.amount);
  }
  const g = after.globals;
  const globals: [string, bigint][] = [
    ['genesisSupply', g.genesisSupply],
    ['reserve', g.reserve],
    ['feePool', g.feePool],
    ['minted', g.minted],
    ['burned', g.burned],
  ];
  for (const [field, n] of globals) inRange(`globals.${field}`, n);

  // I4: the supply equation alone cannot detect equal and opposite posting errors.
  // Reconcile block movements under the v0.1 rules independently of the final total.
  const [left, right] = [after.supplyLeft(), after.supplyRight()];
  const prior = before.globals;
  const problems: string[] = [];
  if (left !== right) {
    problems.push(`balances, bonds, unbonding, reserve and fee pool sum to ${left}; genesis supply + minted - burned is ${right}`);
  }
  if (g.genesisSupply !== prior.genesisSupply) problems.push('genesis supply changed');
  if (g.reserve !== prior.reserve) problems.push('reserve changed');
  if (g.minted !== 0n || prior.minted !== 0n || trace.minted !== 0n) problems.push('v0.1 permits no issuance');
  if (trace.fees < 0n || g.feePool - prior.feePool !== trace.fees) {
    problems.push(`fee pool changed by ${g.feePool - prior.feePool}, recorded fees ${trace.fees}`);
  }
  if (trace.burned < 0n || trace.burned !== trace.slashed || g.burned - prior.burned !== trace.burned) {
    problems.push(`burn counter changed by ${g.burned - prior.burned}, recorded burn ${trace.burned}, slashed ${trace.slashed}`);
  }
  if (problems.length > 0) report('I4', problems.join('; '));

  // I6: an OK transaction passed A and B, under its policy's suite, while that suite was ACTIVE or DEPRECATED.
  for (const t of accepted) {
    const problems: string[] = [];
    if (!(t.sigA && t.sigB)) problems.push(`signature A ${t.sigA}, signature B ${t.sigB}`);
    if (t.suiteId !== t.policySuiteId) problems.push(`witness suite ${t.suiteId} is not the policy suite ${t.policySuiteId}`);
    if (t.suiteStatus !== 'ACTIVE' && t.suiteStatus !== 'DEPRECATED') problems.push(`suite status ${t.suiteStatus}`);
    if (problems.length > 0) report('I6', `${name(t)}: ${problems.join('; ')}`);
  }

  // I8: an OK rotation passed the old A and B and the new policy's PoP, and advanced the epoch by one.
  for (const t of accepted) {
    if (t.type !== 'POLICY_ROTATE') continue;
    const problems: string[] = [];
    if (!(t.sigA && t.sigB && t.pop === true)) problems.push(`signature A ${t.sigA}, signature B ${t.sigB}, PoP ${t.pop}`);
    if (t.epochAfter !== t.epochBefore + 1) problems.push(`policy epoch ${t.epochBefore} -> ${t.epochAfter}`);
    if (problems.length > 0) report('I8', `${name(t)}: ${problems.join('; ')}`);
  }

  return { height: after.lastHeight, checked: [...CHECKED], violations };
}
