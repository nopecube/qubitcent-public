import { equal, hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { CTX } from '../constants.ts';
import { consVerify } from '../crypto/suite-ops.ts';
import type { CryptoBackend } from '../crypto/types.ts';
import { voteSignBytes } from './codec.ts';
import { BLOCK_ID_FLAG, VOTE_TYPE } from './types.ts';
import type { Commit, CommitSig } from './types.ts';
import type { ValidatorSet } from './validator-set.ts';

export interface CommitResult {
  ok: boolean;
  signedPower: bigint;
  totalPower: bigint;
  reason?: string;
}

const VERIFY_COMMIT_CONCURRENCY = 4;

/** A commit entry is a precommit: COMMIT signs the block id, NIL signs a nil vote. */
const entryVerifies = (backend: CryptoBackend, chainId: Bytes, commit: Commit, consKey: Bytes, e: CommitSig): Promise<boolean> => {
  if (e.signature === null) return Promise.resolve(false);
  const msg = voteSignBytes(chainId, {
    type: VOTE_TYPE.PRECOMMIT,
    height: commit.height,
    round: commit.round,
    blockId: e.flag === BLOCK_ID_FLAG.COMMIT ? commit.blockId : null,
    timestampMs: e.timestampMs,
  });
  return consVerify(backend, consKey, msg, CTX.cons, e.signature);
};

/**
 * Checks a commit against the exact validator set that produced it: entry i belongs to validator i.
 * More than 2/3 of the power must have signed COMMIT. All-or-nothing: one bad signature, COMMIT or NIL,
 * fails the whole commit. A `CryptoBackendError` propagates.
 */
export async function verifyCommit(
  backend: CryptoBackend,
  chainId: Bytes,
  vals: ValidatorSet,
  blockId: Bytes,
  height: bigint,
  commit: Commit,
): Promise<CommitResult> {
  const totalPower = vals.totalPower();
  const fail = (reason: string): CommitResult => ({ ok: false, signedPower: 0n, totalPower, reason });
  if (commit.height !== height) return fail('height');
  if (!equal(commit.blockId, blockId)) return fail('block id');
  if (commit.signatures.length !== vals.validators.length) return fail('signature count');
  let signed = 0n;
  for (let i = 0; i < commit.signatures.length; i++) {
    const e = commit.signatures[i]!;
    if (e.flag === BLOCK_ID_FLAG.ABSENT) continue;
    if (!equal(e.validatorAddress, vals.validators[i]!.address)) return fail(`address at index ${i}`);
    if (e.flag === BLOCK_ID_FLAG.COMMIT) signed += vals.validators[i]!.power;
  }
  if (signed * 3n <= totalPower * 2n) return fail('insufficient power');
  for (let first = 0; first < commit.signatures.length; first += VERIFY_COMMIT_CONCURRENCY) {
    const checks: { index: number; entry: CommitSig }[] = [];
    for (let i = first; i < Math.min(first + VERIFY_COMMIT_CONCURRENCY, commit.signatures.length); i++) {
      const entry = commit.signatures[i]!;
      if (entry.flag !== BLOCK_ID_FLAG.ABSENT) checks.push({ index: i, entry });
    }
    const results = await Promise.allSettled(checks.map(({ index, entry }) =>
      Promise.resolve().then(() => entryVerifies(backend, chainId, commit, vals.validators[index]!.consKey, entry))));
    // Verification is concurrent within a small batch, but its observable result follows the
    // original ascending validator order: the first invalid signature fails, while an earlier
    // backend error still propagates before any later invalid signature.
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'rejected') throw result.reason;
      if (!result.value) return fail(`signature at index ${checks[i]!.index}`);
    }
  }
  return { ok: true, signedPower: signed, totalPower };
}

/**
 * Light-client trust check: counts the power of the trusted validators that signed COMMIT, matching
 * entries by address. At least num/den of the trusted power is needed. An address counts once, at its
 * first entry. It compares neither the height nor the block id: checkLightBlock does.
 */
export async function verifyCommitTrusting(
  backend: CryptoBackend,
  chainId: Bytes,
  trusted: ValidatorSet,
  commit: Commit,
  num = 1n,
  den = 3n,
): Promise<CommitResult> {
  if (!(num > 0n && num <= den)) throw new RangeError('trust level must satisfy 0 < num <= den');
  const totalPower = trusted.totalPower();
  const seen = new Set<string>();
  let signed = 0n;
  for (const e of commit.signatures) {
    if (e.flag !== BLOCK_ID_FLAG.COMMIT) continue;
    const key = hex(e.validatorAddress);
    if (seen.has(key)) continue;
    // An address is marked at its first COMMIT entry; a failed verification there is not retried at later entries of the same address.
    const v = trusted.byAddress(e.validatorAddress);
    if (v === null) continue;
    seen.add(key);
    if (await entryVerifies(backend, chainId, commit, v.consKey, e)) signed += v.power;
  }
  if (signed * den < totalPower * num) return { ok: false, signedPower: signed, totalPower, reason: 'insufficient trusted power' };
  return { ok: true, signedPower: signed, totalPower };
}

/** The earliest COMMIT timestamp whose cumulative power strictly exceeds half of the COMMIT power. */
export function bftTime(commit: Commit, vals: ValidatorSet): bigint {
  if (commit.signatures.length !== vals.validators.length) throw new RangeError('signature count does not match the validator set');
  const items: { t: bigint; w: bigint }[] = [];
  let total = 0n;
  commit.signatures.forEach((e, i) => {
    if (e.flag !== BLOCK_ID_FLAG.COMMIT) return;
    const w = vals.validators[i]!.power;
    items.push({ t: e.timestampMs, w });
    total += w;
  });
  if (items.length === 0) throw new RangeError('commit has no block precommits');
  items.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  let half = total / 2n;
  for (const it of items) {
    if (half < it.w) return it.t;
    half -= it.w;
  }
  throw new RangeError('unreachable: weighted median');
}
