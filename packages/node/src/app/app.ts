import {
  CryptoBackendError,
  SigCache,
  LedgerState,
  U64_MAX,
  accountToJson,
  activeSet,
  appHashOf,
  applyTx,
  beginBlock,
  chainIdOf,
  checkGenesisMaturityHorizon,
  checkGenesisSupply,
  checkGenesisValidatorAllocations,
  consKeyHash,
  decodeAddress,
  deserializeState,
  equal,
  executeBlock,
  genesisAccountIds,
  genesisValidators,
  hex,
  paramsFromJson,
  paramsToJson,
  prepareAccountProofs,
  serializeState,
  unbondingOrder,
  staticCheck,
  validatorAddress,
  AddressError,
} from '@qubitcent/core';
import type {
  AccountJson,
  AccountProof,
  BlockContext,
  Bytes,
  ChainParams,
  CommitInfoEntry,
  CryptoBackend,
  ErrorCode,
  FinalizeOutput,
  Genesis,
  InvariantReport,
  Misbehavior,
  SuiteRegistry,
  ValidatorSet,
  ValidatorUpdate,
} from '@qubitcent/core';
import type { Snapshot } from '../store/snapshot.ts';

/** Codes of the node's own mempool: not ledger codes (F6, F7). The app only ever produces M_BACKEND; the mempool the rest. */
export type MempoolCode = 'M_FULL' | 'M_ACCOUNT_LIMIT' | 'M_DUPLICATE' | 'M_PEER_BANNED' | 'M_BACKEND';

export interface CheckTxResult {
  ok: boolean;
  code: 'OK' | ErrorCode | MempoolCode;
  /** Empty when the bytes did not decode (validation steps 1-2). */
  txId: Bytes;
  wtxId: Bytes;
  sender?: Bytes;
  sequence?: bigint;
  fee?: bigint;
  /** The failing validation step (1-13); absent on success and for M_BACKEND. */
  step?: number;
  message?: string;
}

export interface FinalizeRequest {
  height: bigint;
  timeMs: bigint;
  txs: Bytes[];
  lastCommit: CommitInfoEntry[];
  misbehavior: Misbehavior[];
}

/** The node must stop: its state can no longer be trusted (INVARIANT) or its crypto backend failed (BACKEND). */
export class HaltError extends Error {
  reason: 'BACKEND' | 'INVARIANT';
  report: InvariantReport | null;

  constructor(reason: 'BACKEND' | 'INVARIANT', report: InvariantReport | null, message?: string) {
    super(message ?? (reason === 'BACKEND' ? 'node halted: crypto backend failure' : 'node halted: invariant violation'));
    this.name = 'HaltError';
    this.reason = reason;
    this.report = report;
  }
}

export type QueryPath = 'account' | 'validators' | 'params' | 'supply' | 'unbonding';

export interface AccountQueryResult {
  height: bigint;
  account: AccountJson | null;
  proof?: AccountProof;
}

const EMPTY: Bytes = new Uint8Array(0);
const dec = (n: bigint | number): string => n.toString(10);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byKey = <T>(m: Map<string, T>): [string, T][] => [...m.entries()].sort(([a], [b]) => cmp(a, b));


/**
 * The application of one node, in the shape of ABCI++: the consensus engine calls prepareProposal,
 * processProposal, finalizeBlock and commit; the mempool and the RPC call checkTx and query.
 *
 * It holds the committed state, at most one pending block output, and a check state (the committed
 * state plus the transactions checkTx accepted since). A crypto backend failure and, in strict mode,
 * an invariant violation halt it: every consensus-facing call then throws the same HaltError.
 */
export class QubitcentApp {
  private readonly genesis: Genesis;
  private readonly registry: SuiteRegistry;
  private readonly backend: CryptoBackend;
  private readonly strict: boolean;
  /** One cache for every call: its keys bind everything a cached result depends on. */
  private readonly sigCache = new SigCache();

  private params: ChainParams | null = null;
  private chainId: Bytes | null = null;
  private committed: LedgerState | null = null;
  private accountProofs: ReturnType<typeof prepareAccountProofs> | null = null;
  private lastAppHash: Bytes = EMPTY;
  private checkState: LedgerState | null = null;
  private pending: FinalizeOutput | null = null;
  private finalizing = false;
  private finalizedOnce = false;
  private initialized = false;
  private halted: HaltError | null = null;
  private readonly haltListeners: ((e: HaltError) => void)[] = [];
  /** checkTx calls run one at a time: validateTx reads the state before and after its signature await. */
  private checkQueue: Promise<unknown> = Promise.resolve();

  constructor(o: { genesis: Genesis; registry: SuiteRegistry; backend: CryptoBackend; strict: boolean }) {
    this.genesis = o.genesis;
    this.registry = o.registry;
    this.backend = o.backend;
    this.strict = o.strict;
  }

  // ------------------------------------------------------------ chain

  get networkProfile(): Genesis['networkProfile'] {
    return this.genesis.networkProfile;
  }

  private bindChain(): { params: ChainParams; chainId: Bytes } {
    if (this.params === null || this.chainId === null) {
      this.params = paramsFromJson(this.genesis.params);
      this.chainId = chainIdOf(this.genesis);
    }
    return { params: this.params, chainId: this.chainId };
  }

  private requireState(): LedgerState {
    if (this.committed === null) throw new Error('the chain is not initialized: call initChain or importSnapshot first');
    return this.committed;
  }

  /** What a transaction builder needs: available after initChain or importSnapshot. */
  chain(): { chainId: Bytes; registry: SuiteRegistry; params: ChainParams; hrp: string } {
    this.requireState();
    const { params, chainId } = this.bindChain();
    return { chainId, registry: this.registry, params, hrp: this.genesis.addressHrp };
  }

  private blockContext(height: bigint, timeMs: bigint, lastCommit: CommitInfoEntry[], misbehavior: Misbehavior[]): BlockContext {
    const { params, chainId } = this.bindChain();
    return { height, timeMs, chainId, registry: this.registry, params, backend: this.backend, sigCache: this.sigCache, lastCommit, misbehavior };
  }

  /**
   * Builds the genesis state (callable once). Rejections are RangeErrors naming the entry: a supply
   * mismatch, a duplicate account, operator or consensus key, an operator without a genesis account,
   * a self-bond below the minimum, an empty active set.
   */
  async initChain(): Promise<{ validators: ValidatorUpdate[]; appHash: Bytes }> {
    if (this.initialized) throw new Error('initChain was already called');
    const g = this.genesis;
    const { params } = this.bindChain();
    checkGenesisSupply(g);
    if (g.networkProfile === 'mainnet') {
      checkGenesisValidatorAllocations(g, this.registry);
      checkGenesisMaturityHorizon(g);
    }
    const s = new LedgerState();
    for (const { accountId, balance } of genesisAccountIds(g, this.registry)) {
      const key = hex(accountId);
      if (s.accounts.has(key)) throw new RangeError(`genesis: duplicate account ${key}`);
      s.accounts.set(key, { id: accountId, balance, sequence: 0n, policyEpoch: 0, policy: null, createdHeight: 0n });
    }
    for (const v of genesisValidators(g, this.registry)) {
      const operator = hex(v.operator);
      const consKeyId = hex(consKeyHash(v.consKey));
      if (s.validators.has(operator)) throw new RangeError(`genesis: duplicate operator ${operator}`);
      if (s.consKeyOwners.has(consKeyId)) throw new RangeError(`genesis: duplicate consensus key of operator ${operator}`);
      if (!s.accounts.has(operator)) throw new RangeError(`genesis: operator ${operator} has no genesis account`);
      if (v.selfBond < params.minSelfBond) {
        throw new RangeError(`genesis: self-bond ${v.selfBond} of operator ${operator} is below minSelfBond ${params.minSelfBond}`);
      }
      s.validators.set(operator, {
        operator: v.operator,
        consKey: v.consKey,
        keyEpoch: 0,
        pendingKey: null,
        bond: v.selfBond,
        jailedUntilMs: 0n,
        tombstoned: false,
        createdHeight: 0n,
        missedHeights: [],
      });
      s.consKeyOwners.set(consKeyId, { operator, address: hex(validatorAddress(v.consKey)) });
    }
    s.globals = {
      genesisSupply: BigInt(g.genesisSupply),
      reserve: BigInt(g.reserve),
      feePool: 0n,
      minted: 0n,
      burned: 0n,
    };
    s.lastHeight = 0n;
    s.lastBlockTimeMs = BigInt(g.genesisTimeMs);
    const active = activeSet(s, params);
    if (active.length === 0) throw new RangeError('genesis: the active set is empty');
    if (active.reduce((power, validator) => power + validator.power, 0n) > U64_MAX) {
      throw new RangeError('genesis: total active voting power exceeds u64');
    }
    if (s.supplyLeft() !== s.supplyRight()) throw new RangeError('genesis: the supply equation does not hold');

    const appHash = appHashOf(s);
    this.committed = s;
    this.lastAppHash = appHash;
    this.checkState = s.clone();
    this.initialized = true;
    const validators = active.map((v) => ({ consKey: v.consKey, power: v.power })).sort((a, b) => cmp(hex(a.consKey), hex(b.consKey)));
    return { validators, appHash };
  }

  /** The committed height and AppHash. */
  info(): { lastHeight: bigint; lastAppHash: Bytes } {
    const s = this.requireState();
    return { lastHeight: s.lastHeight, lastAppHash: this.lastAppHash };
  }

  /** The committed state itself, not a copy: callers must treat it as read-only. */
  state(): LedgerState {
    return this.requireState();
  }

  // ------------------------------------------------------------ halting

  /** Registers a listener that is told once when the node halts. */
  onHalt(cb: (e: HaltError) => void): void {
    this.haltListeners.push(cb);
  }

  private halt(e: HaltError): HaltError {
    if (this.halted !== null) return this.halted;
    this.halted = e;
    for (const cb of this.haltListeners) {
      try {
        cb(e);
      } catch (err) {
        // A failing listener must not hide the halt from the others or from the caller, but its
        // error must not vanish either: surface it as an uncaught exception.
        queueMicrotask(() => {
          throw err;
        });
      }
    }
    return e;
  }

  private assertRunning(): void {
    if (this.halted !== null) throw this.halted;
  }

  // ------------------------------------------------------------ mempool side

  /**
   * Validates a transaction against the check state (the committed state plus the transactions
   * accepted since the last commit) and, when it is OK, adds it there so that the sender's next
   * sequence validates. NEW and RECHECK behave the same. Calls run one at a time. A crypto backend
   * failure is the local, retryable M_BACKEND: nothing is cached and no peer is blamed.
   */
  checkTx(tx: Bytes, _mode: 'NEW' | 'RECHECK'): Promise<CheckTxResult> {
    const run = this.checkQueue.then(() => this.checkOne(tx));
    this.checkQueue = run.catch(() => undefined);
    return run;
  }

  private async checkOne(tx: Bytes): Promise<CheckTxResult> {
    const committed = this.requireState();
    const state = this.checkState!;
    const { chainId } = this.bindChain();
    const ctx = this.blockContext(committed.lastHeight + 1n, committed.lastBlockTimeMs, [], []);
    try {
      const { validation } = await applyTx(state, ctx, tx);
      if (validation.ok) {
        const { header, txId, wtxId } = validation.tx;
        return { ok: true, code: 'OK', txId, wtxId, sender: header.accountId, sequence: header.sequence, fee: validation.fee };
      }
      return {
        ok: false,
        code: validation.code,
        step: validation.step,
        txId: validation.tx?.txId ?? EMPTY,
        wtxId: validation.tx?.wtxId ?? EMPTY,
        message: validation.message,
      };
    } catch (e) {
      if (!(e instanceof CryptoBackendError)) throw e;
      const checked = staticCheck(tx, this.registry, chainId, this.genesis.params.batchTransfers === 1);
      return {
        ok: false,
        code: 'M_BACKEND',
        txId: checked.ok ? checked.tx.txId : EMPTY,
        wtxId: checked.ok ? checked.tx.wtxId : EMPTY,
        message: e.message,
      };
    }
  }

  // ------------------------------------------------------------ consensus side

  /**
   * Picks the transactions of a proposal from `r.txs`, in order: a transaction that would exceed
   * `maxBytes` (its 4-byte length prefix plus its bytes; the budget of the transactions alone, which
   * the engine derives from the block limit) is skipped, one that fails validation against the state
   * so far is dropped, and the rest are kept. A crypto backend failure propagates: the engine then makes
   * no proposal, and no transaction is judged invalid.
   */
  async prepareProposal(r: {
    height: bigint;
    timeMs: bigint;
    txs: Bytes[];
    maxBytes: number;
    lastCommit: CommitInfoEntry[];
    misbehavior: Misbehavior[];
  }): Promise<Bytes[]> {
    this.assertRunning();
    const committed = this.requireState();
    const ctx = this.blockContext(r.height, r.timeMs, r.lastCommit, r.misbehavior);
    const run = beginBlock(committed, ctx);
    const kept: Bytes[] = [];
    let spent = 0;
    for (const tx of r.txs) {
      const cost = 4 + tx.length;
      if (spent + cost > r.maxBytes) continue;
      const applied = await applyTx(run.state, ctx, tx);
      if (applied.result.code !== 'OK') continue;
      kept.push(tx);
      spent += cost;
    }
    return kept;
  }

  /**
   * ACCEPT only when every transaction is OK and the block breaks no invariant. A crypto backend
   * failure gives REJECT (the node votes nil and produces no evidence); any other exception is a bug and propagates.
   */
  async processProposal(r: FinalizeRequest): Promise<'ACCEPT' | 'REJECT'> {
    try {
      return await this.previewProposal(r);
    } catch (e) {
      if (e instanceof CryptoBackendError) return 'REJECT';
      throw e;
    }
  }

  /** Consensus also checks that this block's updates produce a usable H+2 validator set. */
  async previewProposal(r: FinalizeRequest, nextValidators?: ValidatorSet): Promise<'ACCEPT' | 'REJECT'> {
    this.assertRunning();
    const committed = this.requireState();
    const ctx = this.blockContext(r.height, r.timeMs, r.lastCommit, r.misbehavior);
    const out = await executeBlock(committed, ctx, r.txs);
    if (out.txResults.some((tx) => tx.code !== 'OK') || out.invariants.violations.length > 0) return 'REJECT';
    if (nextValidators !== undefined) {
      try {
        nextValidators.withUpdates(out.validatorUpdates).advance(1);
      } catch (e) {
        if (e instanceof RangeError) return 'REJECT';
        throw e;
      }
    }
    return 'ACCEPT';
  }

  /**
   * Executes the decided block against the committed state and holds the output until commit().
   * A crypto backend failure halts the node (no transaction is marked invalid); in strict mode so
   * does an invariant violation. Non-strict mode returns the output with its report.
   */
  async finalizeBlock(r: FinalizeRequest): Promise<FinalizeOutput> {
    this.assertRunning();
    const committed = this.requireState();
    if (this.finalizing) throw new Error('finalizeBlock: another finalization in progress');
    if (this.pending !== null) throw new Error('finalizeBlock: the previous block was not committed');
    if (r.height !== committed.lastHeight + 1n) throw new Error(`finalizeBlock: expected height ${committed.lastHeight + 1n}, got ${r.height}`);
    const ctx = this.blockContext(r.height, r.timeMs, r.lastCommit, r.misbehavior);
    this.finalizedOnce = true;
    let out: FinalizeOutput;
    // Reserve the height before signature verification yields to another caller.
    this.finalizing = true;
    try {
      out = await executeBlock(committed, ctx, r.txs);
    } catch (e) {
      if (e instanceof CryptoBackendError) throw this.halt(new HaltError('BACKEND', null, `node halted: ${e.message}`));
      throw e;
    } finally {
      this.finalizing = false;
    }
    if (this.strict && out.invariants.violations.length > 0) {
      const ids = out.invariants.violations.map((v) => v.id).join(', ');
      throw this.halt(new HaltError('INVARIANT', out.invariants, `node halted: invariant violation (${ids}) at height ${r.height}`));
    }
    this.pending = out;
    return out;
  }

  /**
   * Makes the pending output the committed state and resets the check state to a copy of it. An
   * output with a rejected transaction or an empty AppHash halts the node in either mode.
   * Nothing is pruned in v0.1, so retainHeight is 0.
   */
  async commit(): Promise<{ appHash: Bytes; retainHeight: bigint }> {
    this.assertRunning();
    this.requireState();
    const out = this.pending;
    if (out === null) throw new Error('commit: there is no finalized block');
    if (out.appHash.length === 0) {
      throw this.halt(new HaltError('INVARIANT', out.invariants, `node halted: block ${out.state.lastHeight} has no AppHash (invariant violation)`));
    }
    // Execution records individual failures for diagnostics. Proposal validation and
    // replay reject the entire block, even if its successful subset conserves supply.
    const rejected = out.txResults.findIndex(tx => tx.code !== 'OK');
    if (rejected !== -1) {
      throw this.halt(new HaltError('INVARIANT', out.invariants,
        `node halted: block ${out.state.lastHeight} contains rejected transaction ${rejected} (${out.txResults[rejected]!.code})`));
    }
    this.committed = out.state;
    this.accountProofs = null;
    this.lastAppHash = out.appHash;
    this.checkState = out.state.clone();
    this.pending = null;
    return { appHash: out.appHash, retainHeight: 0n };
  }

  // ------------------------------------------------------------ queries

  /** Reads the committed state. An unknown path throws Error; a malformed account address throws TypeError. */
  query(path: QueryPath, arg?: string, prove?: boolean): unknown {
    const s = this.requireState();
    const { params } = this.bindChain();
    const hrp = this.genesis.addressHrp;
    switch (path) {
      case 'account': {
        if (arg === undefined) throw new TypeError('query account: an address is required');
        let id: Bytes;
        try {
          id = decodeAddress(arg, hrp);
        } catch (e) {
          if (e instanceof AddressError) throw new TypeError(`query account: ${e.message}`);
          throw e;
        }
        const a = s.account(id);
        const result: AccountQueryResult = { height: s.lastHeight, account: a === undefined ? null : accountToJson(hex(a.id), a) };
        if (prove === true && a !== undefined) {
          this.accountProofs ??= prepareAccountProofs(s);
          const proof = this.accountProofs(id);
          if (proof !== null) result.proof = proof;
        }
        return result;
      }
      case 'validators': {
        const active = new Set(activeSet(s, params).map((v) => hex(v.operator)));
        return byKey(s.validators).map(([k, v]) => ({
          operator: k,
          consKey: hex(v.consKey),
          address: hex(validatorAddress(v.consKey)),
          bond: dec(v.bond),
          power: dec(v.bond / params.powerReduction),
          jailedUntilMs: dec(v.jailedUntilMs),
          createdHeight: dec(v.createdHeight),
          keyEpoch: v.keyEpoch,
          tombstoned: v.tombstoned,
          pendingKey: v.pendingKey === null ? null : { key: hex(v.pendingKey.key), effectiveHeight: dec(v.pendingKey.effectiveHeight) },
          active: active.has(k),
        }));
      }
      case 'params':
        return paramsToJson(params);
      case 'supply': {
        const g = s.globals;
        let balances = 0n;
        let bonds = 0n;
        let unbonding = 0n;
        for (const a of s.accounts.values()) balances += a.balance;
        for (const v of s.validators.values()) bonds += v.bond;
        for (const u of s.unbonding) unbonding += u.amount;
        return {
          genesisSupply: dec(g.genesisSupply),
          reserve: dec(g.reserve),
          feePool: dec(g.feePool),
          minted: dec(g.minted),
          burned: dec(g.burned),
          balances: dec(balances),
          bonds: dec(bonds),
          unbonding: dec(unbonding),
          left: dec(s.supplyLeft()),
          right: dec(s.supplyRight()),
        };
      }
      case 'unbonding':
        return [...s.unbonding].sort(unbondingOrder).map((u) => ({
          operator: hex(u.operator),
          amount: dec(u.amount),
          completionTimeMs: dec(u.completionTimeMs),
          sequence: dec(u.seq),
        }));
      default:
        throw new Error(`query: unknown path ${String(path)}`);
    }
  }

  // ------------------------------------------------------------ snapshots

  exportSnapshot(): Snapshot {
    const s = this.requireState();
    return { height: s.lastHeight, appHash: hex(this.lastAppHash), state: serializeState(s) };
  }

  /**
   * Replaces the state with a snapshot, before the first finalizeBlock only. The AppHash recomputed
   * from the state must equal the trusted one (from the light client), the snapshot's own and the
   * height must be the state's; otherwise nothing changes.
   */
  importSnapshot(s: Snapshot, trustedAppHash: Bytes): void {
    if (this.finalizedOnce) throw new Error('importSnapshot: allowed only before the first finalizeBlock');
    const state = deserializeState(s.state);
    const computed = appHashOf(state);
    if (!equal(computed, trustedAppHash) || hex(computed) !== s.appHash || s.height !== state.lastHeight) {
      throw new Error('snapshot app hash mismatch');
    }
    this.bindChain();
    this.committed = state;
    this.accountProofs = null;
    this.lastAppHash = computed;
    this.checkState = state.clone();
    this.pending = null;
    this.initialized = true;
  }
}
