import { equal, hex, U64_MAX } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import type { ErrorCode } from './constants.ts';
import type { SuiteRegistry } from './crypto/suites.ts';
import type { CryptoBackend } from './crypto/types.ts';
import { checkInvariants } from './invariants.ts';
import type { ExecTrace, InvariantReport, TxTrace } from './invariants.ts';
import type { ChainParams } from './params.ts';
import { consKeyHash, policyEquals, policyHash, validatorAddress } from './policy.ts';
import type { Policy } from './policy.ts';
import { appHashOf } from './state/apphash.ts';
import { unbondingOrder, validatorPower } from './state/state.ts';
import type { Account, LedgerState, Validator } from './state/state.ts';
import { validateTx } from './validate.ts';
import type { SigCache, ValidationResult } from './validate.ts';

/** Evidence that a validator signed two different votes at one height (CometBFT duplicate vote). */
export interface Misbehavior {
  kind: 'DUPLICATE_VOTE';
  validatorAddress: Bytes;
  height: bigint;
  timeMs: bigint;
}

/** One validator's entry in the commit of the previous block. */
export interface CommitInfoEntry {
  validatorAddress: Bytes;
  power: bigint;
  signed: boolean;
}

export interface BlockContext {
  height: bigint;
  /** Block time (ms), from the header: every time rule uses it, never the wall clock. */
  timeMs: bigint;
  chainId: Bytes;
  registry: SuiteRegistry;
  params: ChainParams;
  backend: CryptoBackend;
  sigCache?: SigCache;
  /** Who signed block height - 1; empty for the first block. */
  lastCommit: CommitInfoEntry[];
  misbehavior: Misbehavior[];
}

/** A change to the consensus validator set; power 0 removes the key. The engine applies it at H+2. */
export interface ValidatorUpdate {
  consKey: Bytes;
  power: bigint;
}

/** A failed transaction pays nothing: its fee and weight are 0, and its txId is empty when it did not decode. */
export interface TxResult {
  txId: Bytes;
  code: 'OK' | ErrorCode;
  fee: bigint;
  weight: bigint;
}

export type ChainEventKind =
  | 'TRANSFER'
  | 'ACCOUNT_CREATED'
  | 'POLICY_REVEALED'
  | 'POLICY_ROTATED'
  | 'VALIDATOR_CREATED'
  | 'BONDED'
  | 'UNBOND_STARTED'
  | 'UNBOND_COMPLETED'
  | 'SLASHED'
  | 'TOMBSTONED'
  | 'JAILED'
  | 'UNJAILED'
  | 'KEY_ROTATED';

/** `data` values are strings: ids, keys and hashes as lowercase hex, amounts, heights and times as decimal. */
export interface ChainEvent {
  kind: ChainEventKind;
  data: Record<string, string>;
}

export interface FinalizeOutput {
  state: LedgerState;
  txResults: TxResult[];
  validatorUpdates: ValidatorUpdate[];
  /** Empty when the invariant report has an I3 violation: an amount outside u128 cannot be encoded. */
  appHash: Bytes;
  events: ChainEvent[];
  invariants: InvariantReport;
}

export interface ActiveValidator {
  operator: Bytes;
  /** The pending key when a rotation is pending: the engine's set changes at H+2, with the state. */
  consKey: Bytes;
  power: bigint;
}

/** What one transaction did. `applyTx` returns it and records it nowhere; `recordTx` records it in a run. */
export interface TxApplied {
  validation: ValidationResult;
  result: TxResult;
  trace: TxTrace;
  events: ChainEvent[];
  /** The account a single TRANSFER created, or null. */
  createdAccount: Bytes | null;
  /** All new accounts in output order, including those created by a batch. */
  createdAccounts: Bytes[];
}

/** A block being executed: `state` is a clone of `prev`, which is never modified. */
export interface BlockRun {
  prev: LedgerState;
  state: LedgerState;
  events: ChainEvent[];
  trace: ExecTrace;
  txResults: TxResult[];
}

type Accepted = Extract<ValidationResult, { ok: true }>;

const NONE: Bytes = new Uint8Array(0);
const POP_TYPES: ReadonlySet<string> = new Set(['POLICY_ROTATE', 'VALIDATOR_CREATE', 'VALIDATOR_ROTATE_KEY']);

const dec = (n: bigint | number): string => n.toString(10);
const event = (kind: ChainEventKind, data: Record<string, string>): ChainEvent => ({ kind, data });
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Map entries in key-byte order: the keys are lowercase hex of fixed-length ids. */
const byKey = <T>(m: Map<string, T>): [string, T][] => [...m.entries()].sort(([a], [b]) => cmp(a, b));
const samePolicy = (a: Policy | null, b: Policy | null): boolean => (a === null || b === null ? a === b : policyEquals(a, b));

/**
 * Validator address hex -> operator hex, from the consensus key records in key order (the first
 * record wins). Old keys stay recorded after a rotation, so they still lead to their operator.
 */
function operatorsByAddress(state: LedgerState): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [, o] of byKey(state.consKeyOwners)) if (!owners.has(o.address)) owners.set(o.address, o.operator);
  return owners;
}

function operatorOf(state: LedgerState, id: Bytes): Validator {
  const v = state.validator(id);
  if (v === undefined) throw new Error(`unreachable: validated operator ${hex(id)} has no validator`);
  return v;
}

/**
 * The validators the consensus engine should run with: not tombstoned, not jailed, bonded at least
 * the minimum self-bond, with power floor(bond / powerReduction) > 0; by power, then operator bytes;
 * at most maxValidators.
 */
export function activeSet(state: LedgerState, params: ChainParams): ActiveValidator[] {
  const set: { operator: string; v: ActiveValidator }[] = [];
  for (const [operator, v] of byKey(state.validators)) {
    const power = validatorPower(v, params);
    if (power <= 0n) continue;
    set.push({ operator, v: { operator: v.operator, consKey: v.pendingKey?.key ?? v.consKey, power } });
  }
  set.sort((a, b) => (a.v.power !== b.v.power ? (a.v.power > b.v.power ? -1 : 1) : cmp(a.operator, b.operator)));
  return set.slice(0, params.maxValidators).map((e) => e.v);
}

/** New or changed keys with their power, departed keys with power 0, in key-byte order. */
function setDiff(before: ActiveValidator[], after: ActiveValidator[]): ValidatorUpdate[] {
  const was = new Map(before.map((v) => [hex(v.consKey), v.power]));
  const now = new Set<string>();
  const updates: [string, ValidatorUpdate][] = [];
  for (const v of after) {
    const k = hex(v.consKey);
    now.add(k);
    if (was.get(k) !== v.power) updates.push([k, { consKey: v.consKey, power: v.power }]);
  }
  for (const v of before) {
    const k = hex(v.consKey);
    if (!now.has(k)) updates.push([k, { consKey: v.consKey, power: 0n }]);
  }
  return updates.sort(([a], [b]) => cmp(a, b)).map(([, u]) => u);
}

// ---------------------------------------------------------------- before the transactions

function releaseJails(run: BlockRun, ctx: BlockContext): void {
  for (const [operator, v] of byKey(run.state.validators)) {
    if (v.jailedUntilMs > 0n && v.jailedUntilMs <= ctx.timeMs) {
      v.jailedUntilMs = 0n;
      run.events.push(event('UNJAILED', { operator }));
    }
  }
}

function completeUnbonding(run: BlockRun, ctx: BlockContext): void {
  const { state } = run;
  // The power update from H takes effect at H+2. Start the full hold at H+1, using
  // that block's time now that it is known. Moving the H entries together preserves
  // their sequence numbers: with increasing block times the new deadline is later
  // than those of older entries. An entry's deadline never moves earlier.
  const hasPendingMaturity = state.unbonding.some((u) => u.creationHeight + 1n === ctx.height);
  const completionTimeMs = ctx.timeMs + ctx.params.unbondingMs;
  if (hasPendingMaturity && completionTimeMs > U64_MAX) {
    throw new RangeError('unbonding maturity would exceed the u64 timestamp range');
  }
  for (const u of state.unbonding) {
    if (u.creationHeight + 1n === ctx.height && u.completionTimeMs < completionTimeMs) u.completionTimeMs = completionTimeMs;
  }
  const due = state.unbonding.filter((u) => u.completionTimeMs <= ctx.timeMs).sort(unbondingOrder);
  for (const u of due) {
    const account = state.account(u.operator);
    if (account === undefined) throw new Error(`unbonding operator ${hex(u.operator)} has no account`);
    account.balance += u.amount;
    run.events.push(
      event('UNBOND_COMPLETED', { operator: hex(u.operator), amount: dec(u.amount), completionTimeMs: dec(u.completionTimeMs), seq: dec(u.seq) }),
    );
  }
  if (due.length > 0) state.unbonding = state.unbonding.filter((u) => u.completionTimeMs > ctx.timeMs);
}

/**
 * Duplicate-vote evidence burns slashDoubleSignBps of the bond and each unbonding entry whose
 * stake could still contribute voting power at the evidence height. The validator is tombstoned. Evidence for an unknown or
 * tombstoned validator, from a later height, or older than evidenceMaxAgeMs is ignored.
 */
function applyEvidence(run: BlockRun, ctx: BlockContext): void {
  const { state } = run;
  const { evidenceMaxAgeMs, slashDoubleSignBps } = ctx.params;
  const owners = operatorsByAddress(state);
  const cut = (n: bigint): bigint => (n * slashDoubleSignBps) / 10_000n;
  for (const ev of ctx.misbehavior) {
    if (ev.kind !== 'DUPLICATE_VOTE') continue;
    const address = hex(ev.validatorAddress);
    const operator = owners.get(address);
    const v = operator === undefined ? undefined : state.validators.get(operator);
    if (operator === undefined || v === undefined || v.tombstoned) continue;
    if (ev.height > ctx.height || ctx.timeMs - ev.timeMs > evidenceMaxAgeMs) continue;
    let total = cut(v.bond);
    v.bond -= total;
    const slashable = state.unbonding.filter((u) => equal(u.operator, v.operator) && u.creationHeight + 1n >= ev.height).sort(unbondingOrder);
    for (const u of slashable) {
      const c = cut(u.amount);
      u.amount -= c;
      total += c;
    }
    state.globals.burned += total;
    run.trace.slashed += total;
    run.trace.burned += total;
    v.tombstoned = true;
    run.events.push(event('SLASHED', { operator, address, evidenceHeight: dec(ev.height), amount: dec(total) }));
    run.events.push(event('TOMBSTONED', { operator, address }));
  }
}

function activatePendingKeys(run: BlockRun, ctx: BlockContext): void {
  for (const [, v] of byKey(run.state.validators)) {
    if (v.pendingKey !== null && v.pendingKey.effectiveHeight <= ctx.height) {
      v.consKey = v.pendingKey.key;
      v.pendingKey = null;
    }
  }
}

/**
 * Clones `prev`, sets the block height and time, and runs the steps before the transactions in
 * order: expired jails, evidence, unbonding completion, pending keys. At the exact evidence age
 * limit, the slash applies before the matured principal is paid.
 */
export function beginBlock(prev: LedgerState, ctx: BlockContext): BlockRun {
  const state = prev.clone();
  state.lastHeight = ctx.height;
  state.lastBlockTimeMs = ctx.timeMs;
  const run: BlockRun = {
    prev,
    state,
    events: [],
    trace: { txs: [], minted: 0n, burned: 0n, slashed: 0n, fees: 0n, createdAccounts: [] },
    txResults: [],
  };
  releaseJails(run, ctx);
  applyEvidence(run, ctx);
  completeUnbonding(run, ctx);
  activatePendingKeys(run, ctx);
  return run;
}

// ---------------------------------------------------------------- transactions

/** Apply only fully validated transactions. Every batch output shares the sender's single debit and sequence. */
function applyEffects(state: LedgerState, ctx: BlockContext, v: Accepted, events: ChainEvent[], created: Bytes[]): void {
  const { tx, policy, fee, debit } = v;
  const { header, body } = tx;
  const txId = hex(tx.txId);
  const sender = state.account(header.accountId);
  if (sender === undefined) throw new Error(`unreachable: validated sender ${hex(header.accountId)} has no account`);
  const account = hex(sender.id);
  if (sender.policy === null) {
    sender.policy = { ...policy };
    events.push(event('POLICY_REVEALED', { txId, account, policyHash: hex(policyHash(policy)), suiteId: dec(policy.suiteId) }));
  }
  sender.balance -= debit;
  sender.sequence += 1n;
  state.globals.feePool += fee;

  switch (body.type) {
    case 'TRANSFER':
    case 'TRANSFER_BATCH': {
      for (const { recipient: id, amount } of body.type === 'TRANSFER' ? [body] : body.outputs) {
        let recipient = state.account(id);
        const to = hex(id);
        if (recipient === undefined) {
          recipient = { id, balance: 0n, sequence: 0n, policyEpoch: 0, policy: null, createdHeight: ctx.height };
          state.accounts.set(to, recipient);
          created.push(id);
          events.push(event('ACCOUNT_CREATED', { txId, account: to }));
        }
        // A single self-transfer credits the sender back. Batches cannot include the sender.
        recipient.balance += amount;
        events.push(event('TRANSFER', { txId, from: account, to, amount: dec(amount) }));
      }
      return;
    }
    case 'POLICY_ROTATE': {
      sender.policy = { ...body.newPolicy };
      sender.policyEpoch += 1;
      events.push(
        event('POLICY_ROTATED', {
          txId,
          account,
          policyHash: hex(policyHash(body.newPolicy)),
          policyEpoch: dec(sender.policyEpoch),
          suiteId: dec(body.newPolicy.suiteId),
        }),
      );
      return;
    }
    case 'VALIDATOR_CREATE': {
      const address = hex(validatorAddress(body.consKey));
      state.validators.set(account, {
        operator: sender.id,
        consKey: body.consKey,
        keyEpoch: 0,
        pendingKey: null,
        bond: body.selfBond,
        jailedUntilMs: 0n,
        tombstoned: false,
        createdHeight: ctx.height,
        missedHeights: [],
      });
      state.consKeyOwners.set(hex(consKeyHash(body.consKey)), { operator: account, address });
      events.push(event('VALIDATOR_CREATED', { txId, operator: account, address, bond: dec(body.selfBond) }));
      return;
    }
    case 'VALIDATOR_BOND': {
      const v = operatorOf(state, sender.id);
      v.bond += body.amount;
      events.push(event('BONDED', { txId, operator: account, amount: dec(body.amount), bond: dec(v.bond) }));
      return;
    }
    case 'VALIDATOR_UNBOND': {
      const v = operatorOf(state, sender.id);
      v.bond -= body.amount;
      // Earliest possible maturity; the H+1 block time sets the final deadline.
      const completionTimeMs = ctx.timeMs + ctx.params.unbondingMs;
      // One above the highest sequence number of this operator at that completion time: the unb/ key stays unique.
      let seq = 0;
      for (const u of state.unbonding) {
        if (u.completionTimeMs === completionTimeMs && u.seq >= seq && equal(u.operator, sender.id)) seq = u.seq + 1;
      }
      state.unbonding.push({ operator: sender.id, amount: body.amount, creationHeight: ctx.height, completionTimeMs, seq });
      events.push(
        event('UNBOND_STARTED', { txId, operator: account, amount: dec(body.amount), completionTimeMs: dec(completionTimeMs), seq: dec(seq) }),
      );
      return;
    }
    case 'VALIDATOR_ROTATE_KEY': {
      const v = operatorOf(state, sender.id);
      const effectiveHeight = ctx.height + 2n;
      const address = hex(validatorAddress(body.consKey));
      v.pendingKey = { key: body.consKey, effectiveHeight };
      v.keyEpoch += 1;
      // Recorded now, so no other validator can claim the key while it is pending; the old record stays.
      state.consKeyOwners.set(hex(consKeyHash(body.consKey)), { operator: account, address });
      events.push(event('KEY_ROTATED', { txId, operator: account, address, keyEpoch: dec(v.keyEpoch), effectiveHeight: dec(effectiveHeight) }));
      return;
    }
    case 'UNKNOWN':
      throw new Error('unreachable: a transaction of unknown type passed validation');
  }
}

const senderView = (a: Account | undefined): { balance: bigint; sequence: bigint; policyEpoch: number; policy: Policy | null } => ({
  balance: a?.balance ?? 0n,
  sequence: a?.sequence ?? 0n,
  policyEpoch: a?.policyEpoch ?? 0,
  policy: a?.policy ?? null,
});

/**
 * Validates one transaction against `state` at height `ctx.height` and, only when it is OK, applies
 * its effects to `state` in place; a failed transaction leaves `state` unchanged. Records nothing:
 * the caller decides what to keep. A `CryptoBackendError` propagates.
 */
export async function applyTx(state: LedgerState, ctx: BlockContext, bytes: Bytes): Promise<TxApplied> {
  const validation = await validateTx(
    { state, height: ctx.height, timeMs: ctx.timeMs, chainId: ctx.chainId, registry: ctx.registry, params: ctx.params, backend: ctx.backend, sigCache: ctx.sigCache },
    bytes,
  );
  const tx = validation.tx;
  const sender = tx?.header.accountId ?? NONE;
  const before = senderView(state.account(sender));
  const events: ChainEvent[] = [];
  const createdAccounts: Bytes[] = [];
  if (validation.ok) applyEffects(state, ctx, validation, events, createdAccounts);
  const createdAccount = tx?.body.type === 'TRANSFER' ? createdAccounts[0] ?? null : null;
  const after = senderView(state.account(sender));

  const result: TxResult = validation.ok
    ? { txId: validation.tx.txId, code: 'OK', fee: validation.fee, weight: validation.weight }
    : { txId: tx?.txId ?? NONE, code: validation.code, fee: 0n, weight: 0n };
  const type = tx?.body.type ?? 'UNKNOWN';
  const trace: TxTrace = {
    txId: result.txId,
    type,
    sender,
    code: result.code,
    sigA: validation.ok || validation.step > 11,
    sigB: validation.ok || validation.step > 12,
    // validation's own PoP result (R52), so I8 checks it rather than holding by construction
    pop: POP_TYPES.has(type) ? validation.ok && validation.verified.pop : null,
    suiteId: tx?.witness.suiteId ?? 0,
    suiteStatus: tx === undefined ? 'UNKNOWN' : ctx.registry.statusAt(tx.witness.suiteId, ctx.height),
    policySuiteId: validation.ok ? validation.policy.suiteId : (before.policy ?? tx?.witness.reveal ?? null)?.suiteId ?? 0,
    sequence: tx?.header.sequence ?? 0n,
    seqBefore: before.sequence,
    seqAfter: after.sequence,
    epochBefore: before.policyEpoch,
    epochAfter: after.policyEpoch,
    balanceBefore: before.balance,
    balanceAfter: after.balance,
    policyChanged: !samePolicy(before.policy, after.policy),
  };
  return { validation, result, trace, events, createdAccount, createdAccounts };
}

// ---------------------------------------------------------------- after the transactions

/**
 * Downtime: lastCommit describes block height - 1. A validator that is neither jailed nor
 * tombstoned and did not sign gets that height recorded. The window is the downtimeWindow heights
 * whose signatures this block knows, height - window .. height - 1 (R50): older misses are dropped.
 * More than window - minSigned misses in it jails the validator for downtimeJailMs and empties the record.
 */
function countDowntime(run: BlockRun, ctx: BlockContext): void {
  const { state } = run;
  const windowLen = BigInt(ctx.params.downtimeWindow);
  const minSigned = (windowLen * BigInt(ctx.params.downtimeMinSignedBps) + 9_999n) / 10_000n;
  const owners = operatorsByAddress(state);
  const missed = new Set<string>();
  for (const e of ctx.lastCommit) {
    const operator = e.signed ? undefined : owners.get(hex(e.validatorAddress));
    if (operator !== undefined) missed.add(operator);
  }
  for (const [operator, v] of byKey(state.validators)) {
    const counted = v.jailedUntilMs === 0n && !v.tombstoned;
    if (counted && missed.has(operator)) v.missedHeights.push(ctx.height - 1n);
    v.missedHeights = v.missedHeights.filter((h) => h >= ctx.height - windowLen);
    if (counted && BigInt(v.missedHeights.length) > windowLen - minSigned) {
      const count = v.missedHeights.length;
      v.jailedUntilMs = ctx.timeMs + ctx.params.downtimeJailMs;
      v.missedHeights = [];
      run.events.push(event('JAILED', { operator, jailedUntilMs: dec(v.jailedUntilMs), missed: dec(count) }));
    }
  }
}

/**
 * Runs the steps after the transactions: downtime, the validator updates (the active set of `prev`
 * against that of the new state), the invariants, and the AppHash. With an I3 violation the AppHash
 * is left empty (R51): an amount outside u128 cannot be encoded, and the report is what the app halts on.
 */
export function endBlock(run: BlockRun, ctx: BlockContext): FinalizeOutput {
  countDowntime(run, ctx);
  const validatorUpdates = setDiff(activeSet(run.prev, ctx.params), activeSet(run.state, ctx.params));
  const invariants = checkInvariants(run.prev, run.state, run.trace);
  const unencodable = invariants.violations.some((v) => v.id === 'I3');
  const appHash = unencodable ? new Uint8Array(0) : appHashOf(run.state);
  return { state: run.state, txResults: run.txResults, validatorUpdates, appHash, events: run.events, invariants };
}

/**
 * Records one applied transaction in the run, as executeBlock does for each transaction: its result,
 * trace and events; the fee of an OK transaction in the trace's fees; the accounts it created in the
 * trace's createdAccounts.
 */
export function recordTx(run: BlockRun, applied: TxApplied): void {
  run.txResults.push(applied.result);
  run.trace.txs.push(applied.trace);
  run.events.push(...applied.events);
  if (applied.result.code === 'OK') run.trace.fees += applied.result.fee;
  run.trace.createdAccounts.push(...applied.createdAccounts);
}

/**
 * Executes a block on a copy of `prev` (which is not modified): beginBlock, each transaction in
 * order through applyTx and recordTx, then endBlock. Invariant violations are reported in the
 * output, not thrown (an I3 violation leaves the AppHash empty); a `CryptoBackendError` rejects the call.
 */
export async function executeBlock(prev: LedgerState, ctx: BlockContext, txs: Bytes[]): Promise<FinalizeOutput> {
  const run = beginBlock(prev, ctx);
  for (const bytes of txs) recordTx(run, await applyTx(run.state, ctx, bytes));
  return endBlock(run, ctx);
}
