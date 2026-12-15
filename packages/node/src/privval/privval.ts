// File-based private validator: holds the validator's consensus keys and refuses to sign two different
// votes or proposals for the same height/round/step. The last signed state is persisted before
// a signature is returned.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ascii, APP_HASH_BYTES, CHAIN_ID_BYTES, consKeyOf, consSign, consVerify, CTX, equal, fromHex, HASH_BYTES, hex, PROPOSAL_TAG, proposalSignBytes, QC_SUITE_1, Reader, sha256, voteSignBytes } from '@qubitcent/core';
import type { Bytes, CryptoBackend, Proposal, SuiteKeys, Vote } from '@qubitcent/core';
import { writeNewFile, writeSignerState } from '../store/atomic.ts';

export type PrivValErrorCode =
  | 'REGRESSION' // the request is below the last signed height/round/step
  | 'CONFLICT' // the same height/round/step was signed with different sign bytes
  | 'NO_KEY' // no loaded key file matches the requested consensus key
  | 'LOCKED' // another process (or an unprovably dead one) holds the lock
  | 'CLOSED' // the instance was closed or handed over
  | 'STATE_CORRUPT' // the signing state is missing or invalid
  | 'CHAIN_MISMATCH' // this signer belongs to a different chain
  | 'HANDED_OVER' // the signer is retired or reserved for a takeover
  | 'BAD_HANDOVER' // the takeover file is missing or malformed
  | 'BAD_KEY_FILE'; // a priv_validator_key*.json file is malformed

export class PrivValError extends Error {
  readonly code: PrivValErrorCode;
  constructor(code: PrivValErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PrivValError';
    this.code = code;
  }
}

/** One key file (hex). `consKey` is pkA (1952) || pkB (48). */
export interface PrivValKeyFile {
  suiteId: 1;
  skA: string;
  skB: string;
  consKey: string;
}

export interface PrivValOpenOptions {
  /** Bind the signer to this chain before returning it. Otherwise the first signature binds it. */
  chainId?: Bytes;
  /** A handover addressed to this directory's pending takeover. */
  takeover?: string;
  /** Receives warnings (a reclaimed stale lock). Defaults to console.warn. */
  log?: (message: string) => void;
}

const STATE_FILE = 'privval_state.json';
const LOCK_FILE = 'privval.lock';
/** Mutex (created with `wx`) that serializes the reclaim of a stale lock. */
const RECLAIM_FILE = 'privval.lock.reclaim';
const KEY_FILE = 'priv_validator_key.json';
const KEY_FILE_RE = /^priv_validator_key\.([1-9][0-9]*)\.json$/;
const PK_A_BYTES = 1952;
const PK_B_BYTES = 48;
const CONS_KEY_BYTES = PK_A_BYTES + PK_B_BYTES;
const CONS_SIG_BYTES = QC_SUITE_1.sigPackageLen - 2;
const STATE_VERSION = 2;
const HANDOVER_VERSION = 1;
const HANDOVER_CONTEXT = 'qubitcent/privval-handover/1';

const STEP_PROPOSAL = 1;
const STEP_PREVOTE = 2;
const STEP_PRECOMMIT = 3;

interface Hrs {
  height: bigint;
  round: number;
  step: number;
  signBytesHex: string;
  signatureHex: string;
}

interface Last extends Hrs {
  consKey: string;
}

/** Stored form: a null floor means nothing has been signed. */
interface StoredFloor {
  height: string;
  round: number;
  step: number;
  signBytesHex: string;
  signatureHex: string;
  consKey: string;
}

interface Handover {
  chainId: string;
  destination: string;
  anchorKey: string;
  consKeys: string[];
  floor: StoredFloor | null;
}

interface SignedHandover extends Handover {
  version: typeof HANDOVER_VERSION;
  signature: string;
}

interface SignerState {
  chainId: string | null;
  anchorKey: string | null;
  last: Last | null;
  journalHash: string | null;
  pending: string | null;
  handover: SignedHandover | null;
}

interface LegacyState {
  legacy: true;
  last: Hrs | null;
  handedOver: boolean;
}

interface LockContent {
  pid: number;
  host: string;
  timeMs: number;
  token: string;
}

const isHex = (s: unknown): s is string => typeof s === 'string' && s.length % 2 === 0 && /^[0-9a-f]*$/.test(s);
const isSizedHex = (s: unknown, bytes: number): s is string => typeof s === 'string' && s.length === bytes * 2 && isHex(s);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const isDestination = (v: unknown): v is string => isSizedHex(v, 32);
const isConsKey = (v: unknown): v is string => isSizedHex(v, CONS_KEY_BYTES);
const isChainId = (v: unknown): v is string => isSizedHex(v, CHAIN_ID_BYTES);

/** Mode of every file this module writes: key files, the state file and the handover file. */
const FILE_MODE = 0o600;

const compareHrs = (a: { height: bigint; round: number; step: number }, b: { height: bigint; round: number; step: number }): number => {
  if (a.height !== b.height) return a.height < b.height ? -1 : 1;
  if (a.round !== b.round) return a.round < b.round ? -1 : 1;
  if (a.step !== b.step) return a.step < b.step ? -1 : 1;
  return 0;
};

const parseHrs = (o: Record<string, unknown>): Hrs | null => {
  const { height, round, step, signBytesHex, signatureHex } = o;
  if (typeof height !== 'string' || height.length > 20 || !/^(0|[1-9][0-9]*)$/.test(height)) return null;
  if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > 0xffffffff) return null;
  if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > STEP_PRECOMMIT) return null;
  if (!isHex(signBytesHex) || !isHex(signatureHex)) return null;
  const h = BigInt(height);
  if (h > 0xffffffffffffffffn) return null;
  if (step === 0 ? h !== 0n || round !== 0 || signBytesHex !== '' || signatureHex !== '' : h === 0n || !isSizedHex(signatureHex, CONS_SIG_BYTES)) return null;
  return { height: h, round, step, signBytesHex, signatureHex };
};

const toStored = (last: Last | null): StoredFloor | null =>
  last === null ? null : {
    height: last.height.toString(), round: last.round, step: last.step,
    signBytesHex: last.signBytesHex, signatureHex: last.signatureHex, consKey: last.consKey,
  };

const parseFloor = (raw: unknown): Last | null => {
  if (!isObject(raw) || !isConsKey(raw.consKey)) return null;
  const hrs = parseHrs(raw);
  return hrs === null || hrs.step === 0 ? null : { ...hrs, consKey: raw.consKey };
};

/** Check that the signed bytes bind the stored HRS and recover the chain ID of that signature. */
const floorChain = (floor: Hrs): string | null => {
  const bytes = fromHex(floor.signBytesHex);
  const r = new Reader(bytes);
  try {
    const tag = r.u8();
    const chainId = r.fixed(CHAIN_ID_BYTES);
    const height = r.u64();
    const round = r.u32();
    if (height !== floor.height || round !== floor.round) return null;
    const expectedTag = floor.step === STEP_PROPOSAL ? PROPOSAL_TAG : floor.step - 1;
    if (tag !== expectedTag) return null;
    const field = floor.step === STEP_PROPOSAL ? r.u32() | 0 : r.u8();
    const blockId = r.fixed(HASH_BYTES);
    const timestampMs = r.u64();
    r.end();
    if (floor.step !== STEP_PROPOSAL && field > 1) return null;
    const canonical = tag === PROPOSAL_TAG
      ? proposalSignBytes(chainId, { height, round, polRound: field, blockId, timestampMs })
      : voteSignBytes(chainId, { type: tag === 1 ? 1 : 2, height, round, blockId: field === 1 ? null : blockId, timestampMs });
    return equal(bytes, canonical) ? hex(chainId) : null;
  } catch {
    return null;
  }
};

const handoverBytes = (h: Handover): Bytes => ascii(JSON.stringify({
  version: HANDOVER_VERSION, chainId: h.chainId, destination: h.destination,
  anchorKey: h.anchorKey, consKeys: h.consKeys, floor: h.floor,
}));

const parseHandover = (raw: unknown): SignedHandover | null => {
  if (!isObject(raw) || raw.version !== HANDOVER_VERSION || !isChainId(raw.chainId) ||
      !isDestination(raw.destination) || !isConsKey(raw.anchorKey) || !isSizedHex(raw.signature, CONS_SIG_BYTES) ||
      !Array.isArray(raw.consKeys) || !raw.consKeys.every(isConsKey)) return null;
  const consKeys = raw.consKeys as string[];
  if (!consKeys.includes(raw.anchorKey) || consKeys.some((key, i) => i > 0 && consKeys[i - 1]! >= key)) return null;
  const floor = parseFloor(raw.floor);
  if (raw.floor !== null && floor === null) return null;
  return {
    version: HANDOVER_VERSION, chainId: raw.chainId, destination: raw.destination, anchorKey: raw.anchorKey,
    consKeys, floor: toStored(floor), signature: raw.signature,
  };
};

const stateChecksum = (state: Record<string, unknown>): string =>
  hex(sha256(new TextEncoder().encode(JSON.stringify(state))));

const stateJson = (state: SignerState): string => {
  const fields = {
    version: STATE_VERSION, chainId: state.chainId, anchorKey: state.anchorKey, floor: toStored(state.last),
    pending: state.pending, handover: state.handover, journalHash: state.journalHash,
  };
  return JSON.stringify({ ...fields, checksum: stateChecksum(fields) });
};

const emptyState = (anchorKey: string | null, chainId: string | null = null): SignerState =>
  ({ anchorKey, chainId, last: null, pending: null, handover: null, journalHash: null });

const asChainId = (chainId: Bytes): string => {
  if (chainId.length !== CHAIN_ID_BYTES) throw new RangeError(`chainId: expected ${CHAIN_ID_BYTES} bytes`);
  return hex(chainId);
};

const checkChain = (expected: string | null, actual: string | null): void => {
  if (expected !== null && actual !== null && expected !== actual) throw new PrivValError('CHAIN_MISMATCH', 'the private validator belongs to a different chain');
};

interface LoadedKey {
  keys: SuiteKeys;
  consKey: Bytes;
  consKeyHex: string;
}

const parseKeyFile = (name: string, text: string): LoadedKey => {
  const bad = (why: string): PrivValError => new PrivValError('BAD_KEY_FILE', `${name}: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw bad('not valid JSON');
  }
  if (!isObject(raw) || raw.suiteId !== 1 || !isHex(raw.skA) || !isHex(raw.skB) || !isHex(raw.consKey)) throw bad('wrong shape');
  const consKey = fromHex(raw.consKey);
  if (consKey.length !== CONS_KEY_BYTES) throw bad('consKey has the wrong length');
  const keys: SuiteKeys = {
    suiteId: 1,
    a: { publicKey: consKey.slice(0, PK_A_BYTES), secretKey: fromHex(raw.skA) },
    b: { publicKey: consKey.slice(PK_A_BYTES), secretKey: fromHex(raw.skB) },
  };
  return { keys, consKey, consKeyHex: raw.consKey };
};

/** True when `pid` is provably not running on this host (kill(pid, 0) fails with ESRCH). */
const pidIsDead = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return errno(e) === 'ESRCH';
  }
};

export class FilePrivVal {
  readonly #dir: string;
  readonly #backend: CryptoBackend;
  readonly #lockToken: string;
  readonly #keys = new Map<string, LoadedKey>(); // by consKey hex
  readonly #state: SignerState;
  #closed = false;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(dir: string, backend: CryptoBackend, lockToken: string, state: SignerState) {
    this.#dir = dir;
    this.#backend = backend;
    this.#lockToken = lockToken;
    this.#state = state;
  }

  static async open(dir: string, backend: CryptoBackend, opts: PrivValOpenOptions = {}): Promise<FilePrivVal> {
    const chain = opts.chainId === undefined ? null : asChainId(opts.chainId);
    const log = opts.log ?? ((m: string): void => console.warn(m));
    await mkdir(dir, { recursive: true });
    const token = await FilePrivVal.#acquireLock(dir, log);
    try {
      const stored = await FilePrivVal.#readState(dir);
      const keys = await FilePrivVal.#loadKeys(dir);
      if (stored === null && keys.size > 0) {
        throw new PrivValError('STATE_CORRUPT', `${STATE_FILE} is missing for existing keys; restore the last signing state before opening`);
      }
      const legacy = stored !== null && 'legacy' in stored;
      const state = legacy ? await FilePrivVal.#migrateLegacy(stored, keys, backend) : (stored ?? emptyState(null));
      checkChain(chain, state.chainId);
      if (opts.takeover !== undefined) {
        await FilePrivVal.#takeover(state, opts.takeover, keys, backend);
      } else if (state.pending !== null || state.handover !== null) {
        throw new PrivValError('HANDED_OVER', 'this signer must complete a destination-bound takeover before signing');
      } else {
        if (state.anchorKey !== null && !keys.has(state.anchorKey)) throw new PrivValError('NO_KEY', 'the original signing key is missing from this directory');
        await FilePrivVal.#verifyFloor(state.last, state.chainId, keys, backend, 'STATE_CORRUPT');
      }
      const bind = state.chainId === null && chain !== null && state.anchorKey !== null;
      if (bind) state.chainId = chain;
      // Refresh a loaded floor before returning its cached signature. A prior writer may have
      // reached the file but failed while making its update durable.
      if (stored !== null) {
        await writeSignerState(join(dir, STATE_FILE), stateJson(state), FILE_MODE);
      }
      const pv = new FilePrivVal(dir, backend, token, state);
      for (const [k, v] of keys) pv.#keys.set(k, v);
      return pv;
    } catch (e) {
      await FilePrivVal.#releaseLock(dir, token);
      throw e;
    }
  }

  /**
   * Reserve a new or previously retired directory for a transfer. Do this before placing any keys
   * in a new destination. The returned challenge is sent to the source operator.
   */
  static async prepareTakeover(dir: string, chainId: Bytes): Promise<string> {
    const chain = asChainId(chainId);
    await mkdir(dir, { recursive: true });
    const token = await FilePrivVal.#acquireLock(dir, () => undefined);
    try {
      const stored = await FilePrivVal.#readState(dir);
      if (stored === null) {
        if ((await FilePrivVal.#loadKeys(dir)).size > 0) throw new PrivValError('STATE_CORRUPT', 'existing keys are missing their signing state');
        const state = { ...emptyState(null, chain), pending: randomBytes(32).toString('hex') };
        await writeNewFile(join(dir, STATE_FILE), stateJson(state), FILE_MODE);
        return state.pending;
      }
      if ('legacy' in stored || (stored.pending === null && stored.handover === null)) {
        throw new PrivValError('BAD_HANDOVER', 'the destination already owns its signing state');
      }
      checkChain(chain, stored.chainId);
      if (stored.pending !== null) return stored.pending;
      const pending = randomBytes(32).toString('hex');
      await writeSignerState(join(dir, STATE_FILE), stateJson({ ...stored, chainId: chain, pending, handover: null }), FILE_MODE);
      return pending;
    } finally {
      await FilePrivVal.#releaseLock(dir, token);
    }
  }

  /**
   * Writes a new key file atomically (`priv_validator_key.json`, or the next free
   * `priv_validator_key.<n>.json`) and returns its consensus key. Needs no lock, and never overwrites a file.
   */
  static async addKeyFile(dir: string, keys: SuiteKeys): Promise<Bytes> {
    if (keys.suiteId !== 1) throw new RangeError('privval key files hold QC-SUITE-1 keys only');
    const consKey = consKeyOf(keys);
    const body: PrivValKeyFile = { suiteId: 1, skA: hex(keys.a.secretKey), skB: hex(keys.b.secretKey), consKey: hex(consKey) };
    const data = JSON.stringify(body);
    await mkdir(dir, { recursive: true });
    const stored = await FilePrivVal.#readState(dir);
    if (stored === null) {
      if ((await FilePrivVal.#loadKeys(dir)).size > 0) throw new PrivValError('STATE_CORRUPT', 'existing keys are missing their signing state');
      await writeNewFile(join(dir, STATE_FILE), stateJson(emptyState(body.consKey)), FILE_MODE);
    } else if ('legacy' in stored ? stored.handedOver : stored.handover !== null) {
      throw new PrivValError('HANDED_OVER', 'prepare this retired signer for takeover before adding keys');
    }
    const tmp = join(dir, `${KEY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    await writeNewFile(tmp, data, FILE_MODE);
    try {
      for (;;) {
        const names = (await readdir(dir)).filter((n) => n === KEY_FILE || KEY_FILE_RE.test(n));
        const used = names.map((n) => (n === KEY_FILE ? 0 : Number(KEY_FILE_RE.exec(n)?.[1])));
        const next = used.length === 0 ? 0 : Math.max(...used) + 1;
        const target = join(dir, next === 0 ? KEY_FILE : `priv_validator_key.${next}.json`);
        try {
          linkSync(tmp, target); // fails with EEXIST instead of replacing a key file
          return consKey;
        } catch (e) {
          if (errno(e) !== 'EEXIST') throw e;
        }
      }
    } finally {
      unlinkSync(tmp);
    }
  }

  /** Removes a lock only after reclaiming it from a provably dead process on this host. */
  static async forceUnlock(dir: string): Promise<boolean> {
    try {
      await readFile(join(dir, LOCK_FILE), 'utf8');
    } catch (e) {
      if (errno(e) === 'ENOENT') return false;
      throw e;
    }
    const token = await FilePrivVal.#acquireLock(dir, () => undefined);
    await FilePrivVal.#releaseLock(dir, token);
    return true;
  }

  /** The consensus keys of the key files loaded so far. Throws CLOSED after close/handover. */
  consKeys(): Bytes[] {
    this.#assertOpen();
    return [...this.#keys.values()].map((k) => k.consKey.slice());
  }

  /** Highest height signed by this key set, including a floor imported during takeover. */
  lastSignedHeight(): bigint | null {
    this.#assertOpen();
    return this.#state.last?.height ?? null;
  }

  /** The signing floor and the local consensus journal digest written in the same durable update. */
  lastSigningRecovery(): { height: bigint; round: number; step: number; journalHash: Bytes } | null {
    this.#assertOpen();
    const { last, journalHash } = this.#state;
    if (last === null || journalHash === null) return null;
    return { height: last.height, round: last.round, step: last.step, journalHash: fromHex(journalHash) };
  }

  /** The persisted signed vote bound to the current journal digest, if the floor is a vote. */
  lastSignedMessage(): { chainId: Bytes; height: bigint; round: number; step: number; signBytes: Bytes; signature: Bytes; journalHash: Bytes } | null {
    this.#assertOpen();
    const { last, chainId, journalHash } = this.#state;
    if (last === null || chainId === null || journalHash === null || last.step === STEP_PROPOSAL) return null;
    try {
      const signBytes = fromHex(last.signBytesHex);
      const reader = new Reader(signBytes);
      const type = reader.u8();
      const signedChain = reader.fixed(CHAIN_ID_BYTES);
      const height = reader.u64();
      const round = reader.u32();
      const nilFlag = reader.u8();
      const blockId = reader.fixed(HASH_BYTES);
      reader.u64(); // timestamp
      reader.end();
      const expectedStep = type === 1 ? STEP_PREVOTE : type === 2 ? STEP_PRECOMMIT : 0;
      if (expectedStep !== last.step || hex(signedChain) !== chainId || hex(signedChain) !== floorChain(last) ||
          height !== last.height || round !== last.round || (nilFlag !== 0 && nilFlag !== 1) ||
          (nilFlag === 1 && blockId.some((byte) => byte !== 0))) return null;
      return {
        chainId: signedChain.slice(), height, round, step: last.step,
        signBytes: signBytes.slice(), signature: fromHex(last.signatureHex), journalHash: fromHex(journalHash),
      };
    } catch {
      return null;
    }
  }

  async signVote(chainId: Bytes, v: Omit<Vote, 'signature'>, consKey: Bytes, journalHash?: Bytes): Promise<Bytes> {
    const step = v.type === 1 ? STEP_PREVOTE : STEP_PRECOMMIT;
    return this.#sign(asChainId(chainId), v.height, v.round, step, voteSignBytes(chainId, v), hex(consKey), journalHash);
  }

  async signProposal(chainId: Bytes, p: Omit<Proposal, 'signature'>, consKey: Bytes, journalHash?: Bytes): Promise<Bytes> {
    return this.#sign(asChainId(chainId), p.height, p.round, STEP_PROPOSAL, proposalSignBytes(chainId, p), hex(consKey), journalHash);
  }

  /** Releases the lock. After this every call throws CLOSED. */
  async close(): Promise<void> {
    await this.#enqueue(async () => {
      if (this.#closed) return;
      this.#closed = true;
      await FilePrivVal.#releaseLock(this.#dir, this.#lockToken);
    });
  }

  /**
   * Close the signer and persist the signed, destination-bound transfer before writing it out.
   * After a failed export `resumeHandover` can write the same transfer without reopening the signer.
   */
  handover(outFile: string, destination: string): Promise<void> {
    return this.#enqueue(async () => {
      this.#assertOpen();
      if (!isDestination(destination)) throw new PrivValError('BAD_HANDOVER', 'invalid takeover challenge');
      const { chainId, anchorKey, last } = this.#state;
      if (chainId === null || anchorKey === null) throw new PrivValError('BAD_HANDOVER', 'bind the signer to a chain and provide a signer key before transfer');
      await this.#assertLock();
      const keys = await FilePrivVal.#loadKeys(this.#dir);
      const signer = keys.get(anchorKey);
      if (signer === undefined) throw new PrivValError('NO_KEY', 'the original signing key is missing from this directory');
      await FilePrivVal.#verifyFloor(last, chainId, keys, this.#backend, 'STATE_CORRUPT');
      this.#closed = true;
      try {
        const transfer: Handover = { chainId, destination, anchorKey, consKeys: [...keys.keys()].sort(), floor: toStored(last) };
        const signature = await consSign(this.#backend, signer.keys, handoverBytes(transfer), HANDOVER_CONTEXT);
        const handover: SignedHandover = { version: HANDOVER_VERSION, ...transfer, signature: hex(signature) };
        await this.#assertLock();
        await writeSignerState(join(this.#dir, STATE_FILE), stateJson({ ...this.#state, handover }), FILE_MODE);
        await this.#assertLock();
        await writeNewFile(outFile, JSON.stringify(handover), FILE_MODE);
      } finally {
        await FilePrivVal.#releaseLock(this.#dir, this.#lockToken);
      }
    });
  }

  /** Retry an export after the transfer was persisted. This path has no signing capability. */
  static async resumeHandover(dir: string, outFile: string): Promise<void> {
    const token = await FilePrivVal.#acquireLock(dir, () => undefined);
    try {
      const state = await FilePrivVal.#readState(dir);
      if (state === null || 'legacy' in state || state.handover === null) throw new PrivValError('BAD_HANDOVER', 'no persisted transfer to export');
      // A previous write may have failed during sync even though the retired state is readable.
      await writeSignerState(join(dir, STATE_FILE), stateJson(state), FILE_MODE);
      await writeNewFile(outFile, JSON.stringify(state.handover), FILE_MODE);
    } finally {
      await FilePrivVal.#releaseLock(dir, token);
    }
  }

  // -------------------------------------------------------------- internals

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #assertOpen(): void {
    if (this.#closed) throw new PrivValError('CLOSED', 'the private validator is closed');
  }

  async #assertLock(): Promise<void> {
    try {
      const held: unknown = JSON.parse(await readFile(join(this.#dir, LOCK_FILE), 'utf8'));
      if (isObject(held) && held.token === this.#lockToken) return;
    } catch {
      // An unreadable lock is an unknown owner and cannot authorize signing.
    }
    this.#closed = true;
    throw new PrivValError('LOCKED', 'the private validator no longer owns its lock');
  }

  /** Order: key lookup, HRS check, sign, atomic state write, return. */
  #sign(chainId: string, height: bigint, round: number, step: number, signBytes: Bytes, wanted: string, journalHash?: Bytes): Promise<Bytes> {
    if (journalHash !== undefined && journalHash.length !== APP_HASH_BYTES) throw new RangeError('invalid consensus journal digest length');
    const digest = journalHash === undefined ? null : hex(journalHash);
    return this.#enqueue(async () => {
      this.#assertOpen();
      checkChain(chainId, this.#state.chainId);
      if (height === 0n) throw new RangeError('private validator height must be positive');
      await this.#assertLock();
      if (this.#state.anchorKey === null) throw new PrivValError('NO_KEY', 'provision a key and reopen the private validator');
      let key = this.#keys.get(wanted);
      if (key === undefined) {
        // Not loaded: the key file may have been added since open (key rotation); rescan once.
        for (const [k, v] of await FilePrivVal.#loadKeys(this.#dir)) if (!this.#keys.has(k)) this.#keys.set(k, v);
        key = this.#keys.get(wanted);
        if (key === undefined) throw new PrivValError('NO_KEY', 'no key file matches the requested consensus key');
      }
      const signBytesHex = hex(signBytes);
      const req = { height, round, step };
      const last = this.#state.last;
      if (last !== null) {
        const c = compareHrs(req, last);
        if (c < 0) throw new PrivValError('REGRESSION', `request (${height},${round},${step}) is below the last signed (${last.height},${last.round},${last.step})`);
        if (c === 0) {
          if (signBytesHex === last.signBytesHex && wanted === last.consKey && (digest === null || digest === this.#state.journalHash)) {
            return fromHex(last.signatureHex);
          }
          throw new PrivValError('CONFLICT', `different key, sign bytes or journal for the already signed (${height},${round},${step})`);
        }
      }
      const signature = await consSign(this.#backend, key.keys, signBytes, CTX.cons);
      const next: Last = { height, round, step, signBytesHex, signatureHex: hex(signature), consKey: wanted };
      await this.#assertLock();
      try {
        await writeSignerState(join(this.#dir, STATE_FILE), stateJson({ ...this.#state, chainId, last: next, journalHash: digest }), FILE_MODE);
      } catch (e) {
        this.#closed = true;
        await FilePrivVal.#releaseLock(this.#dir, this.#lockToken).catch(() => undefined);
        throw e;
      }
      await this.#assertLock();
      this.#state.last = next;
      this.#state.chainId = chainId;
      this.#state.journalHash = digest;
      return signature;
    });
  }

  static async #readState(dir: string): Promise<SignerState | LegacyState | null> {
    let text: string;
    try {
      text = await readFile(join(dir, STATE_FILE), 'utf8');
    } catch (e) {
      if (errno(e) === 'ENOENT') return null;
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new PrivValError('STATE_CORRUPT', `${STATE_FILE} is not valid JSON`);
    }
    const bad = (): never => { throw new PrivValError('STATE_CORRUPT', `${STATE_FILE} has invalid fields`); };
    if (!isObject(raw)) return bad();
    if (raw.version === undefined && typeof raw.handedOver === 'boolean') {
      const hrs = parseHrs(raw);
      if (hrs === null) return bad();
      return { legacy: true, last: hrs.step === 0 ? null : hrs, handedOver: raw.handedOver };
    }
    const { checksum, ...fields } = raw;
    if (!isSizedHex(checksum, 32) || checksum !== stateChecksum(fields)) return bad();
    const { chainId, anchorKey, pending, journalHash = null } = fields;
    if (raw.version !== STATE_VERSION || (chainId !== null && !isChainId(chainId)) ||
        (anchorKey !== null && !isConsKey(anchorKey)) || (pending !== null && !isDestination(pending)) ||
        (journalHash !== null && !isSizedHex(journalHash, APP_HASH_BYTES))) return bad();
    const last = parseFloor(raw.floor);
    const handover = parseHandover(raw.handover);
    if ((raw.floor !== null && last === null) || (raw.handover !== null && handover === null)) return bad();
    if (anchorKey === null && pending === null) return bad();
    if (last !== null && (chainId === null || anchorKey === null)) return bad();
    if (last === null && journalHash !== null) return bad();
    if (pending !== null && (chainId === null || handover !== null)) return bad();
    if (handover !== null && (handover.chainId !== chainId || handover.anchorKey !== anchorKey ||
        JSON.stringify(handover.floor) !== JSON.stringify(toStored(last)))) return bad();
    return { chainId, anchorKey, last, pending, handover, journalHash };
  }

  /** Preserve a legacy HRS only when its exact sign bytes and signing key can be verified. */
  static async #migrateLegacy(stored: LegacyState, keys: Map<string, LoadedKey>, backend: CryptoBackend): Promise<SignerState> {
    if (stored.handedOver) throw new PrivValError('HANDED_OVER', 'the legacy signer was handed over');
    const { last } = stored;
    const chainId = last === null ? null : floorChain(last);
    if (last === null || chainId === null) throw new PrivValError('STATE_CORRUPT', 'legacy signer state has no verifiable signing history');
    const message = fromHex(last.signBytesHex);
    const signature = fromHex(last.signatureHex);
    for (const key of keys.values()) {
      if (await consVerify(backend, key.consKey, message, CTX.cons, signature)) {
        return { ...emptyState(key.consKeyHex, chainId), last: { ...last, consKey: key.consKeyHex } };
      }
    }
    throw new PrivValError('STATE_CORRUPT', 'legacy signing state does not verify under any loaded key');
  }

  static async #verifyFloor(last: Last | null, chainId: string | null, keys: Map<string, LoadedKey>, backend: CryptoBackend, code: 'STATE_CORRUPT' | 'BAD_HANDOVER'): Promise<void> {
    if (last === null) return;
    const expected = keys.get(last.consKey);
    if (expected === undefined || chainId === null || floorChain(last) !== chainId ||
        !(await consVerify(backend, expected.consKey, fromHex(last.signBytesHex), CTX.cons, fromHex(last.signatureHex)))) {
      throw new PrivValError(code, 'the signing floor does not verify for its chain, height, round, step and key');
    }
  }

  static async #takeover(state: SignerState, path: string, keys: Map<string, LoadedKey>, backend: CryptoBackend): Promise<void> {
    const bad = (why: string): PrivValError => new PrivValError('BAD_HANDOVER', why);
    if (state.pending === null) throw bad('this directory has no pending takeover');
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw bad('the handover file is missing or not valid JSON');
    }
    const transfer = parseHandover(raw);
    if (transfer === null) throw bad('the handover file has invalid fields');
    if (transfer.destination !== state.pending) throw bad('the handover was issued to a different destination');
    if (transfer.chainId !== state.chainId) throw bad('the handover belongs to a different chain');
    if (state.anchorKey !== null && transfer.anchorKey !== state.anchorKey) throw bad('the handover belongs to a different signer');
    if (keys.size !== transfer.consKeys.length || transfer.consKeys.some((key) => !keys.has(key))) {
      throw new PrivValError('NO_KEY', 'the handover and destination must have the same consensus keys');
    }
    if (!(await consVerify(backend, fromHex(transfer.anchorKey), handoverBytes(transfer), HANDOVER_CONTEXT, fromHex(transfer.signature)))) {
      throw bad('the handover authorization does not verify');
    }
    const floor = parseFloor(transfer.floor);
    await FilePrivVal.#verifyFloor(floor, state.chainId, keys, backend, 'BAD_HANDOVER');
    if (state.last !== null) {
      const order = floor === null ? -1 : compareHrs(floor, state.last);
      if (order < 0) throw bad('the handover would lower the signing floor');
      if (order === 0 && JSON.stringify(toStored(floor)) !== JSON.stringify(toStored(state.last))) {
        throw bad('the handover disagrees with the local floor at the same height, round and step');
      }
    }
    state.anchorKey = transfer.anchorKey;
    state.last = floor;
    state.journalHash = null;
    state.pending = null;
  }

  /** Every priv_validator_key.json and priv_validator_key.<n>.json of the directory, in file-name order. */
  static async #loadKeys(dir: string): Promise<Map<string, LoadedKey>> {
    const out = new Map<string, LoadedKey>();
    const names = (await readdir(dir)).filter((n) => n === KEY_FILE || KEY_FILE_RE.test(n)).sort();
    for (const name of names) {
      const k = parseKeyFile(name, await readFile(join(dir, name), 'utf8'));
      if (!out.has(k.consKeyHex)) out.set(k.consKeyHex, k);
    }
    return out;
  }

  static async #acquireLock(dir: string, log: (m: string) => void): Promise<string> {
    const path = join(dir, LOCK_FILE);
    const token = randomBytes(8).toString('hex');
    const content: LockContent = { pid: process.pid, host: hostname(), timeMs: Date.now(), token };
    const create = (): void => {
      const fd = openSync(path, 'wx', FILE_MODE);
      try {
        writeSync(fd, JSON.stringify(content));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    };
    try {
      create();
      return token;
    } catch (e) {
      if (errno(e) !== 'EEXIST') throw e;
    }
    // A lock exists: reclaim it only when it provably belongs to a dead process on this very host.
    // The reclaim runs under the `privval.lock.reclaim` mutex (wx): without it two openers could both
    // judge the same lock stale, and the slower one would unlink the fresh lock of the faster one.
    let heldText: string;
    let held: unknown;
    try {
      heldText = await readFile(path, 'utf8');
      held = JSON.parse(heldText);
    } catch {
      throw new PrivValError('LOCKED', `${LOCK_FILE} exists and its owner cannot be verified`);
    }
    const stale =
      isObject(held) && held.host === hostname() && typeof held.pid === 'number' && Number.isInteger(held.pid) && held.pid > 0 && pidIsDead(held.pid);
    if (!stale) throw new PrivValError('LOCKED', `${LOCK_FILE} is held by another process or machine`);
    const mutex = join(dir, RECLAIM_FILE);
    try {
      closeSync(openSync(mutex, 'wx', FILE_MODE));
    } catch (e) {
      if (errno(e) === 'EEXIST') throw new PrivValError('LOCKED', `${RECLAIM_FILE} exists and its owner cannot be verified`);
      throw e;
    }
    try {
      // Re-read under the mutex: only the very lock we judged stale may be removed.
      let again: string | null;
      try {
        again = await readFile(path, 'utf8');
      } catch (e) {
        if (errno(e) !== 'ENOENT') throw e;
        again = null;
      }
      if (again !== heldText) throw new PrivValError('LOCKED', `${LOCK_FILE} changed while it was being reclaimed`);
      log(`privval: reclaiming stale lock of dead process ${String((held as { pid: number }).pid)} on ${hostname()}`);
      await unlink(path);
      try {
        create();
      } catch (e) {
        if (errno(e) === 'EEXIST') throw new PrivValError('LOCKED', `${LOCK_FILE} was taken by another process`);
        throw e;
      }
    } finally {
      await unlink(mutex).catch(() => undefined);
    }
    return token;
  }

  /** Removes the lock only if it is still ours. */
  static async #releaseLock(dir: string, token: string): Promise<void> {
    const path = join(dir, LOCK_FILE);
    try {
      const held: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (isObject(held) && held.token === token) await unlink(path);
    } catch (e) {
      if (!(e instanceof SyntaxError) && errno(e) !== 'ENOENT') throw e;
    }
  }
}
