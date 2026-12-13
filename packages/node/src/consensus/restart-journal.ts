import { open } from 'node:fs/promises';
import { CHAIN_ID_BYTES, HASH_BYTES, U64_MAX, VOTE_BYTES, decodeBlock, decodeVote, encodeBlock, encodeVote, equal, fromHex, hex, taggedHash } from '@qubitcent/core';
import type { Block, Bytes, Vote } from '@qubitcent/core';
import { writeAtomic } from '../store/atomic.ts';

const VERSION = 1;
const TAG = 'qubitcent/restart-journal/1';

interface LockedRound {
  round: number;
  block: Block;
  prevotes: Vote[];
}

export interface RestartJournal {
  chainId: Bytes;
  height: bigint;
  parentId: Bytes;
  lock: LockedRound | null;
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Published before the corresponding HRS update, whose signer record commits to the digest. */
export async function writeRestartJournal(path: string, entry: RestartJournal): Promise<Bytes> {
  const { lock } = entry;
  const text = JSON.stringify({
    version: VERSION,
    chainId: hex(entry.chainId),
    height: entry.height.toString(),
    parentId: hex(entry.parentId),
    lock: lock === null ? null : {
      round: lock.round,
      block: hex(encodeBlock(lock.block)),
      prevotes: lock.prevotes.map((vote) => hex(encodeVote(vote))),
    },
  });
  await writeAtomic(path, text, 0o600);
  return taggedHash(TAG, new TextEncoder().encode(text));
}

/** Only the exact journal committed by the local signer may be considered for recovery. */
export async function readRestartJournal(path: string, digest: Bytes, maxBlockBytes: number, validatorCount: number): Promise<RestartJournal> {
  const file = await open(path, 'r');
  let raw: unknown;
  try {
    const stat = await file.stat();
    const maxBytes = 2048 + 2 * maxBlockBytes + (2 * VOTE_BYTES + 3) * validatorCount;
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('consensus restart journal exceeds its size budget');
    const bytes = await file.readFile();
    if (!equal(taggedHash(TAG, bytes), digest)) throw new Error('journal does not match the signing floor');
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally {
    await file.close();
  }
  const bad = (): never => { throw new Error('invalid consensus restart journal'); };
  if (!object(raw) || raw.version !== VERSION || typeof raw.chainId !== 'string' ||
      raw.chainId.length !== 2 * CHAIN_ID_BYTES || typeof raw.parentId !== 'string' || raw.parentId.length !== 2 * HASH_BYTES ||
      typeof raw.height !== 'string' || !/^[1-9][0-9]{0,19}$/.test(raw.height)) return bad();
  const height = BigInt(raw.height);
  if (height > U64_MAX) return bad();
  const journal: RestartJournal = { chainId: fromHex(raw.chainId), height, parentId: fromHex(raw.parentId), lock: null };
  const lock = raw.lock;
  if (lock === null) return journal;
  if (!object(lock) || typeof lock.round !== 'number' || !Number.isSafeInteger(lock.round) || lock.round < 0 ||
      lock.round > 0xffff_ffff || typeof lock.block !== 'string' || lock.block.length > 2 * maxBlockBytes ||
      !Array.isArray(lock.prevotes) || lock.prevotes.length > validatorCount) return bad();
  const prevotes = lock.prevotes.map((vote: unknown) => {
    if (typeof vote !== 'string' || vote.length !== 2 * VOTE_BYTES) return bad();
    return decodeVote(fromHex(vote));
  });
  journal.lock = { round: lock.round, block: decodeBlock(fromHex(lock.block)), prevotes };
  return journal;
}
