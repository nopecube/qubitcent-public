import { mkdirSync } from 'node:fs';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { U64_MAX, appHashOf, deserializeState, equal, fromHex, hex, serializeState } from '@qubitcent/core';
import type { Bytes, LedgerState } from '@qubitcent/core';
import { writeAtomic } from './atomic.ts';
import { StoreError } from './block-store.ts';
import { readSnapshot, writeSnapshot } from './snapshot.ts';
import type { Snapshot } from './snapshot.ts';

/** The committed state as the state store keeps it; `snapshot` is the same state in the form importSnapshot takes. */
export interface SavedState {
  state: LedgerState;
  height: bigint;
  appHash: Bytes;
  snapshot: Snapshot;
}

const STATE_FILE = 'state.json';
const SNAPSHOT_DIR = 'snapshots';
const SNAPSHOT_RE = /^snapshot-(0|[1-9][0-9]*)\.json$/;
/** Rolling snapshots in addition to bounded bootstrap checkpoints. */
const SNAPSHOTS_KEPT = 2;
/** Keep the highest checkpoint at or below H=100 for bounded state-sync replay. */
const EARLY_BOOTSTRAP_MAX_HEIGHT = 100n;
/** A shorter authenticated prefix for chains where H=100 exceeds the replay budget. */
export const DENSE_BOOTSTRAP_HEIGHT = 10n;
const DEC = /^(0|[1-9][0-9]*)$/;
const APP_HASH_HEX = /^[0-9a-f]{96}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The node's committed state on disk: `state.json` = { version: 1, height, appHash, state } written atomically
 * after every block (the block store is written first), and snapshots in `snapshots/`.
 * Writes run one at a time in call order.
 */
export class StateStore {
  readonly #dir: string;
  readonly #snapshots: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.#dir = dir;
    this.#snapshots = join(dir, SNAPSHOT_DIR);
    mkdirSync(this.#snapshots, { recursive: true });
  }

  save(state: LedgerState, appHash: Bytes, height: bigint): Promise<void> {
    const data = JSON.stringify({ version: 1, height: height.toString(10), appHash: hex(appHash), state: serializeState(state) });
    return this.#enqueue(() => writeAtomic(join(this.#dir, STATE_FILE), data));
  }

  /**
   * The saved state, or null when there is none. An unreadable or truncated file, a missing field, a state
   * that does not deserialize, or a height or AppHash that disagrees with the state is CORRUPT.
   */
  async load(): Promise<SavedState | null> {
    const path = join(this.#dir, STATE_FILE);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
    const corrupt = (why: string): never => {
      throw new StoreError('CORRUPT', `${path}: ${why}`);
    };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      return corrupt(`invalid JSON: ${(e as Error).message}`);
    }
    if (!isObject(raw) || Object.keys(raw).sort().join(',') !== 'appHash,height,state,version') return corrupt('wrong fields');
    if (raw.version !== 1) return corrupt('unknown version');
    if (typeof raw.height !== 'string' || !DEC.test(raw.height) || BigInt(raw.height) > U64_MAX) return corrupt('height: not a decimal u64');
    if (typeof raw.appHash !== 'string' || !APP_HASH_HEX.test(raw.appHash)) return corrupt('appHash: not 48 bytes of lowercase hex');
    if (typeof raw.state !== 'string') return corrupt('state: not a string');
    const height = BigInt(raw.height);
    const appHash = fromHex(raw.appHash);
    let state: LedgerState;
    try {
      state = deserializeState(raw.state);
    } catch (e) {
      return corrupt(`state: ${(e as Error).message}`);
    }
    if (state.lastHeight !== height) return corrupt(`the state is at height ${state.lastHeight}, the file says ${height}`);
    if (!equal(appHashOf(state), appHash)) return corrupt('the AppHash does not match the state');
    return { state, height, appHash, snapshot: { height, appHash: raw.appHash, state: raw.state } };
  }

  /** Keep the two newest, H=10 and the highest checkpoint at or below H=100. */
  saveSnapshot(s: Snapshot): Promise<void> {
    return this.#enqueue(async () => {
      await writeSnapshot(this.#snapshots, s);
      const heights = await this.#snapshotHeights();
      // Heights are descending: keep the highest available early checkpoint so later saves can
      // replace an older placeholder with a more useful one closer to the replay ceiling.
      const early = heights.find((h) => h <= EARLY_BOOTSTRAP_MAX_HEIGHT);
      for (const h of heights.slice(SNAPSHOTS_KEPT)) {
        if (h !== early && h !== DENSE_BOOTSTRAP_HEIGHT) await unlink(join(this.#snapshots, `snapshot-${h}.json`)).catch(() => undefined);
      }
    });
  }

  async hasBootstrapSnapshot(): Promise<boolean> {
    return (await this.#snapshotHeights()).includes(DENSE_BOOTSTRAP_HEIGHT);
  }

  /** An upgrade may add the missing short prefix after full verification without pruning existing files. */
  backfillBootstrapSnapshot(s: Snapshot): Promise<void> {
    return this.#enqueue(async () => {
      if (s.height !== DENSE_BOOTSTRAP_HEIGHT) throw new RangeError('wrong bootstrap snapshot height');
      if (!(await this.hasBootstrapSnapshot())) await writeSnapshot(this.#snapshots, s);
    });
  }

  /** The highest snapshot, or null when there is none. A malformed file throws (readSnapshot's TypeError). */
  async latestSnapshot(): Promise<Snapshot | null> {
    const [top] = await this.#snapshotHeights();
    return top === undefined ? null : readSnapshot(join(this.#snapshots, `snapshot-${top}.json`));
  }

  /** Filter by replay limits before reading the selected snapshot. */
  async latestSnapshotAtOrBelow(maxHeight: bigint, fits?: (height: bigint) => boolean): Promise<Snapshot | null> {
    const height = (await this.#snapshotHeights()).find((candidate) => candidate <= maxHeight && (fits === undefined || fits(candidate)));
    return height === undefined ? null : readSnapshot(join(this.#snapshots, `snapshot-${height}.json`));
  }

  /** Snapshot heights on disk, highest first: the candidate restart checkpoints. */
  snapshotHeights(): Promise<bigint[]> {
    return this.#snapshotHeights();
  }

  /** The snapshot at exactly `height`. A malformed file throws (readSnapshot's TypeError). */
  snapshotAt(height: bigint): Promise<Snapshot> {
    return readSnapshot(join(this.#snapshots, `snapshot-${height.toString(10)}.json`));
  }

  async #snapshotHeights(): Promise<bigint[]> {
    return (await readdir(this.#snapshots))
      .map((n) => SNAPSHOT_RE.exec(n)?.[1])
      .filter((x): x is string => x !== undefined)
      .map((x) => BigInt(x))
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  }

  #enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(job);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
