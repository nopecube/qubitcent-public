import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { U64_MAX } from '@qubitcent/core';
import { writeAtomic } from './atomic.ts';

/** A committed state at one height: `appHash` is lowercase hex, `state` is the serializeState JSON. */
export interface Snapshot {
  height: bigint;
  appHash: string;
  state: string;
}

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const APP_HASH_HEX = /^[0-9a-f]{96}$/;

/**
 * Writes `snapshot-<height>.json` into `dir` (created when missing): temp file in the same
 * directory, fsync, then rename over the target, so a reader never sees a partial file.
 * Returns the path of the file.
 */
export async function writeSnapshot(dir: string, s: Snapshot): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `snapshot-${s.height.toString(10)}.json`);
  await writeAtomic(path, JSON.stringify({ height: s.height.toString(10), appHash: s.appHash, state: s.state }));
  return path;
}

/** Strict parse of a snapshot file: any malformed content throws TypeError. */
export async function readSnapshot(path: string): Promise<Snapshot> {
  const text = await readFile(path, 'utf8');
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (e) {
    throw new TypeError(`snapshot: invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) throw new TypeError('snapshot: expected an object');
  const o = root as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (keys !== 'appHash,height,state') throw new TypeError('snapshot: expected exactly the fields height, appHash and state');
  if (typeof o.height !== 'string' || !DECIMAL.test(o.height)) throw new TypeError('snapshot.height: expected a decimal string');
  const height = BigInt(o.height);
  if (height > U64_MAX) throw new TypeError('snapshot.height: out of range');
  if (typeof o.appHash !== 'string' || !APP_HASH_HEX.test(o.appHash)) throw new TypeError('snapshot.appHash: expected 96 lowercase hex digits');
  if (typeof o.state !== 'string') throw new TypeError('snapshot.state: expected a string');
  return { height, appHash: o.appHash, state: o.state };
}
