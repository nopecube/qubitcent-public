import { equal } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { headerHash } from '../consensus/codec.ts';
import { HASH_BYTES } from '../consensus/types.ts';
import { checkLightBlock } from '../consensus/validate-block.ts';
import type { LightBlock } from '../consensus/validate-block.ts';
import { verifyCommit, verifyCommitTrusting } from '../consensus/verify-commit.ts';
import { ValidatorSet } from '../consensus/validator-set.ts';
import { CryptoBackendError } from '../crypto/types.ts';
import type { CryptoBackend } from '../crypto/types.ts';
import type { TrustRoot } from './trust-root.ts';

/**
 * A source of light blocks, e.g. a node's `/light/:h` over RPC. Its blocks must come from strict decoding
 * (`decodeHeader`, `decodeCommit`, `ValidatorSet.fromJSON`): checkLightBlock throws on a header with wrong field lengths.
 */
export interface LightProvider {
  id: string;
  lightBlock(height: bigint | 'latest'): Promise<LightBlock>;
}

export type LightClientErrorCode =
  | 'NO_WITNESS'
  | 'NO_TRUST_ROOT'
  | 'HALTED'
  | 'EXPIRED'
  | 'ROOT_MISMATCH'
  | 'INVALID_LIGHT_BLOCK'
  | 'VALIDATORS_MISMATCH'
  | 'COMMIT'
  | 'NOT_ENOUGH_TRUST'
  | 'TIME'
  | 'CLOCK_DRIFT'
  | 'CHAIN_BROKEN'
  | 'CONFLICT'
  | 'NO_WITNESS_RESPONSE'
  | 'TOO_MANY_BLOCKS'
  | 'STALE_TRUST'
  | 'PROVIDER';

/** A verification failure. A `CryptoBackendError` is never wrapped in one: it propagates as it is. */
export class LightClientError extends Error {
  readonly code: LightClientErrorCode;

  constructor(code: LightClientErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'LightClientError';
    this.code = code;
  }
}

export interface LightClientStatus {
  state: 'UNTRUSTED' | 'TRUSTED' | 'EXPIRED' | 'HALTED';
  reason?: string;
  height?: bigint;
}

export interface LightClientOptions {
  chainId: Bytes;
  backend: CryptoBackend;
  /** How long a trusted header stays usable (DEFAULT_PARAMS.trustPeriodMs, 14 days). */
  trustPeriodMs: bigint;
  /** Local wall clock in Unix milliseconds. */
  now: () => bigint;
  primary: LightProvider;
  /** At least one is required (U7); with none the client stays UNTRUSTED with NO_WITNESS. */
  witnesses: LightProvider[];
  /** How far a header time may lie ahead of now(); default 10 000. */
  maxClockDriftMs?: bigint;
  /** Primary fetches allowed in one verifyTo call (bisection included); default 256. */
  maxLightBlocks?: number;
}

/** Verified blocks kept besides the highest trusted one. */
const RECENT_BLOCKS = 256;

/** One init or verifyTo call: its primary fetches, and the blocks it verified, which become trusted only when it succeeds. */
interface Run {
  generation: number;
  fetched: number;
  verified: LightBlock[];
}

const copySet = (set: ValidatorSet): ValidatorSet => new ValidatorSet(
  set.validators.map((v) => ({ ...v, address: new Uint8Array(v.address), consKey: new Uint8Array(v.consKey) })),
);

/** Detaches a provider-owned light block while preserving ValidatorSet behavior. */
const copyLightBlock = (lb: LightBlock): LightBlock => ({
  header: {
    ...lb.header,
    chainId: new Uint8Array(lb.header.chainId),
    lastBlockId: new Uint8Array(lb.header.lastBlockId),
    lastCommitHash: new Uint8Array(lb.header.lastCommitHash),
    dataHash: new Uint8Array(lb.header.dataHash),
    validatorsHash: new Uint8Array(lb.header.validatorsHash),
    nextValidatorsHash: new Uint8Array(lb.header.nextValidatorsHash),
    appHash: new Uint8Array(lb.header.appHash),
    lastResultsHash: new Uint8Array(lb.header.lastResultsHash),
    evidenceHash: new Uint8Array(lb.header.evidenceHash),
    proposerAddress: new Uint8Array(lb.header.proposerAddress),
  },
  commit: {
    ...lb.commit,
    blockId: new Uint8Array(lb.commit.blockId),
    signatures: lb.commit.signatures.map((s) => ({
      ...s,
      validatorAddress: new Uint8Array(s.validatorAddress),
      signature: s.signature === null ? null : new Uint8Array(s.signature),
    })),
  },
  validators: copySet(lb.validators),
  nextValidators: copySet(lb.nextValidators),
});

/**
 * Light client (design §13, F2). It trusts a block only after checkLightBlock, a commit check and a witness
 * comparison: adjacent steps need the announced next set and > 2/3 of it; skipping steps need >= 1/3 of the
 * trusted next set and > 2/3 of the new set, and bisect when the 1/3 is missing. Lower heights are reached
 * through the hash chain. A failed call trusts nothing new; a witness with another header halts the client for good.
 */
export class LightClient {
  readonly #chainId: Bytes;
  readonly #backend: CryptoBackend;
  readonly #trustPeriodMs: bigint;
  readonly #now: () => bigint;
  readonly #primary: LightProvider;
  readonly #witnesses: readonly LightProvider[];
  readonly #maxClockDriftMs: bigint;
  readonly #maxLightBlocks: number;
  /** The highest trusted block; null before init. */
  #trusted: LightBlock | null = null;
  /** Other verified heights, oldest insertion first; at most RECENT_BLOCKS. */
  #recent = new Map<bigint, LightBlock>();
  /** The height of the first witness conflict; once set, the client is halted for good. */
  #haltedAt: bigint | null = null;
  /** Counts successful inits: a call that began under an older root leaves the new root's state alone. */
  #generation = 0;

  constructor(o: LightClientOptions) {
    const maxClockDriftMs = o.maxClockDriftMs ?? 10_000n;
    const maxLightBlocks = o.maxLightBlocks ?? 256;
    if (o.trustPeriodMs <= 0n) throw new RangeError('trustPeriodMs must be positive');
    if (maxClockDriftMs < 0n) throw new RangeError('maxClockDriftMs must not be negative');
    if (!Number.isSafeInteger(maxLightBlocks) || maxLightBlocks < 1) throw new RangeError('maxLightBlocks must be a positive integer');
    this.#chainId = new Uint8Array(o.chainId);
    this.#backend = o.backend;
    this.#trustPeriodMs = o.trustPeriodMs;
    this.#now = o.now;
    this.#primary = o.primary;
    const witnesses = new Map<string, LightProvider>();
    for (const witness of o.witnesses) {
      const id = witness.id.trim();
      if (id !== '' && id !== o.primary.id.trim() && !witnesses.has(id)) witnesses.set(id, witness);
    }
    this.#witnesses = [...witnesses.values()];
    this.#maxClockDriftMs = maxClockDriftMs;
    this.#maxLightBlocks = maxLightBlocks;
  }

  status(): LightClientStatus {
    if (this.#witnesses.length === 0) return { state: 'UNTRUSTED', reason: 'NO_WITNESS' };
    if (this.#haltedAt !== null) return { state: 'HALTED', reason: 'CONFLICT', height: this.#haltedAt };
    if (this.#trusted === null) return { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' };
    const height = this.#trusted.header.height;
    return this.#expired(this.#trusted, this.#now()) ? { state: 'EXPIRED', height } : { state: 'TRUSTED', height };
  }

  /** Verifies the root's block and makes it the only trusted block. Also the way out of EXPIRED. */
  async init(root: TrustRoot): Promise<void> {
    this.#checkUsable();
    const candidate = { height: root.height, headerHash: new Uint8Array(root.headerHash), sources: [...root.sources] };
    const generation = this.#generation;
    const sources = new Set(candidate.sources.map((source) => source.trim()).filter((source) => source !== ''));
    if (sources.size < 2) throw new LightClientError('NO_TRUST_ROOT', 'two independent source identities are required');
    if (candidate.height < 1n || candidate.headerHash.length !== HASH_BYTES) throw new LightClientError('ROOT_MISMATCH', 'invalid height or header hash');
    const lb = await this.#fetch(candidate.height, { generation, fetched: 0, verified: [] });
    this.#checkConsistent(lb);
    const id = headerHash(lb.header);
    if (!equal(id, candidate.headerHash)) throw new LightClientError('ROOT_MISMATCH', `height ${candidate.height}`);
    await this.#checkCommit(lb, id);
    this.#checkRootFresh(lb);
    await this.#compareWithWitnesses(lb, generation);
    this.#checkRootFresh(lb);
    this.#checkCurrentGeneration(generation);
    this.#trusted = lb;
    this.#recent.clear();
    this.#generation += 1;
  }

  /** Returns the verified block of height `h` ('latest' asks the primary which height that is). */
  async verifyTo(h: bigint | 'latest'): Promise<LightBlock> {
    this.#checkUsable();
    const trusted = this.#trusted;
    if (trusted === null) throw new LightClientError('NO_TRUST_ROOT');
    if (this.#expired(trusted, this.#now())) throw new LightClientError('EXPIRED', `trusted height ${trusted.header.height}`);
    if (h !== 'latest' && h < 1n) throw new RangeError('height must be at least 1');
    const generation = this.#generation;
    const run: Run = { generation, fetched: 0, verified: [] };
    let latest: LightBlock | null = null;
    let height = h;
    if (height === 'latest') {
      latest = await this.#fetch('latest', run);
      height = latest.header.height;
    }
    const cached = this.#cached(height);
    if (cached !== null) {
      this.#checkAnchorCurrent(trusted, generation);
      return copyLightBlock(cached);
    }
    const lb =
      height > trusted.header.height
        ? await this.#forward(trusted, latest ?? (await this.#fetch(height, run)), run)
        : await this.#backward(height, trusted, latest, run);
    this.#checkAnchorCurrent(trusted, generation);
    this.#keep(run.verified);
    return copyLightBlock(lb);
  }

  // ---------------------------------------------------------------- steps

  /** Verifies `lb` from `anchor`; when the skip lacks 1/3 of the trusted power, through the pivot first. */
  async #forward(anchor: LightBlock, lb: LightBlock, run: Run): Promise<LightBlock> {
    try {
      await this.#step(anchor, lb, run);
      return lb;
    } catch (e) {
      if (!(e instanceof LightClientError) || e.code !== 'NOT_ENOUGH_TRUST') throw e;
    }
    const from = anchor.header.height;
    const pivot = await this.#forward(anchor, await this.#fetch(from + (lb.header.height - from) / 2n, run), run);
    return this.#forward(pivot, lb, run);
  }

  /** One forward step. Cheap checks run first, signatures next and the witness comparison last. */
  async #step(anchor: LightBlock, lb: LightBlock, run: Run): Promise<void> {
    this.#checkConsistent(lb);
    const now = this.#now();
    if (this.#expired(anchor, now)) throw new LightClientError('EXPIRED', `trusted height ${anchor.header.height}`);
    if (lb.header.timeMs <= anchor.header.timeMs) throw new LightClientError('TIME', `height ${lb.header.height} is not later than trusted height ${anchor.header.height}`);
    this.#checkClock(lb, now);
    if (lb.header.height === anchor.header.height + 1n) {
      if (!equal(lb.header.validatorsHash, anchor.header.nextValidatorsHash)) {
        throw new LightClientError('VALIDATORS_MISMATCH', `height ${lb.header.height}`);
      }
    } else {
      // The trusted block's next set is the newer of its two verified sets.
      const t = await verifyCommitTrusting(this.#backend, this.#chainId, anchor.nextValidators, lb.commit);
      if (!t.ok) throw new LightClientError('NOT_ENOUGH_TRUST', `height ${anchor.header.height} -> ${lb.header.height}`);
    }
    await this.#checkCommit(lb, headerHash(lb.header));
    await this.#compareWithWitnesses(lb, run.generation);
    run.verified.push(lb);
  }

  /** Walks down from the nearest verified height above `h` through lastBlockId; no signatures, witnesses or time. */
  async #backward(h: bigint, trusted: LightBlock, latest: LightBlock | null, run: Run): Promise<LightBlock> {
    let upper = this.#nearestAbove(h, trusted);
    while (upper.header.height > h) {
      const k = upper.header.height - 1n;
      const lower = latest !== null && k === h ? latest : await this.#fetch(k, run);
      this.#checkConsistent(lower);
      if (!equal(headerHash(lower.header), upper.header.lastBlockId)) throw new LightClientError('CHAIN_BROKEN', `height ${k}`);
      run.verified.push(lower);
      upper = lower;
    }
    return upper;
  }

  // ---------------------------------------------------------------- checks

  /** Throws unless the client may verify at all: it has a witness and is not halted. */
  #checkUsable(): void {
    if (this.#witnesses.length === 0) throw new LightClientError('NO_WITNESS');
    this.#checkNotHalted();
  }

  #checkNotHalted(): void {
    if (this.#haltedAt !== null) throw new LightClientError('HALTED', `witness conflict at height ${this.#haltedAt}`);
  }

  #checkRootFresh(lb: LightBlock): void {
    const now = this.#now();
    if (this.#expired(lb, now)) throw new LightClientError('EXPIRED', `root header of height ${lb.header.height}`);
    this.#checkClock(lb, now);
  }

  #checkCurrentGeneration(generation: number): void {
    this.#checkNotHalted();
    if (generation !== this.#generation) throw new LightClientError('STALE_TRUST', 'trust root changed during verification');
  }

  #checkAnchorCurrent(anchor: LightBlock, generation: number): void {
    this.#checkCurrentGeneration(generation);
    if (this.#expired(anchor, this.#now())) throw new LightClientError('EXPIRED', `trusted height ${anchor.header.height}`);
  }

  #expired(lb: LightBlock, now: bigint): boolean {
    return now - lb.header.timeMs > this.#trustPeriodMs;
  }

  #checkClock(lb: LightBlock, now: bigint): void {
    if (lb.header.timeMs > now + this.#maxClockDriftMs) throw new LightClientError('CLOCK_DRIFT', `height ${lb.header.height}`);
  }

  #checkConsistent(lb: LightBlock): void {
    const reason = checkLightBlock(lb, this.#chainId);
    if (reason !== null) throw new LightClientError('INVALID_LIGHT_BLOCK', reason);
  }

  /** > 2/3 of the block's own set signed it; a `CryptoBackendError` propagates. */
  async #checkCommit(lb: LightBlock, id: Bytes): Promise<void> {
    const r = await verifyCommit(this.#backend, this.#chainId, lb.validators, id, lb.header.height, lb.commit);
    if (!r.ok) throw new LightClientError('COMMIT', r.reason ?? 'invalid');
  }

  /**
   * Asks every witness for the same height. A witness that throws, or answers with another height, is ignored;
   * a different header halts the client for good; at least one witness must confirm the header.
   */
  async #compareWithWitnesses(lb: LightBlock, generation: number): Promise<void> {
    const h = lb.header.height;
    const id = headerHash(lb.header);
    const answers = await Promise.allSettled(
      this.#witnesses.map(async (w) => {
        const wb = await w.lightBlock(h);
        if (wb.header.height !== h) throw new Error(`witness ${w.id} answered height ${wb.header.height}`);
        return headerHash(wb.header);
      }),
    );
    this.#checkCurrentGeneration(generation);
    let confirmed = 0;
    for (let i = 0; i < answers.length; i++) {
      const a = answers[i]!;
      if (a.status === 'rejected') continue;
      if (!equal(a.value, id)) {
        this.#haltedAt ??= h;
        throw new LightClientError('CONFLICT', `witness ${this.#witnesses[i]!.id} has another header at height ${h}`);
      }
      confirmed++;
    }
    if (confirmed === 0) throw new LightClientError('NO_WITNESS_RESPONSE', `height ${h}`);
  }

  // ---------------------------------------------------------------- primary and cache

  async #fetch(h: bigint | 'latest', run: Run): Promise<LightBlock> {
    run.fetched += 1;
    if (run.fetched > this.#maxLightBlocks) throw new LightClientError('TOO_MANY_BLOCKS', `more than ${this.#maxLightBlocks} light blocks`);
    let lb: LightBlock;
    try {
      lb = copyLightBlock(await this.#primary.lightBlock(h));
    } catch (e) {
      if (e instanceof CryptoBackendError) throw e;
      throw new LightClientError('PROVIDER', `${this.#primary.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (h === 'latest' ? lb.header.height < 1n : lb.header.height !== h) {
      throw new LightClientError('PROVIDER', `${this.#primary.id} answered height ${lb.header.height} for ${h}`);
    }
    return lb;
  }

  #cached(h: bigint): LightBlock | null {
    if (this.#trusted !== null && this.#trusted.header.height === h) return this.#trusted;
    return this.#recent.get(h) ?? null;
  }

  /**
   * The verified block with the lowest height above `h`. It starts from the trusted block the call began with,
   * which is above `h`, so a concurrent init that installs a lower root cannot make the walk start below `h`.
   */
  #nearestAbove(h: bigint, trusted: LightBlock): LightBlock {
    let best = trusted;
    for (const [k, lb] of this.#recent) if (k > h && k < best.header.height) best = lb;
    return best;
  }

  /**
   * Makes the blocks of a successful call trusted: a higher block replaces the highest, the rest join the recent
   * ones. The caller checks its anchor immediately before this synchronous update.
   */
  #keep(verified: LightBlock[]): void {
    for (const lb of verified) {
      const h = lb.header.height;
      const top = this.#trusted!;
      if (h === top.header.height) continue;
      if (h > top.header.height) {
        this.#trusted = lb;
        this.#remember(top);
      } else this.#remember(lb);
    }
  }

  #remember(lb: LightBlock): void {
    const h = lb.header.height;
    this.#recent.delete(h);
    this.#recent.set(h, lb);
    while (this.#recent.size > RECENT_BLOCKS) this.#recent.delete(this.#recent.keys().next().value!);
  }
}
