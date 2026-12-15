import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { verify as cryptoVerify } from 'node:crypto';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { CryptoBackendError } from '../src/crypto/types.ts';
import { CTX } from '../src/constants.ts';
import { consKeyOf, consVerify } from '../src/crypto/suite-ops.ts';
import { DecodeError } from '../src/errors.ts';
import { sha256 } from '../src/hash.ts';
import { concat, equal } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { validatorAddress } from '../src/policy.ts';
import type { TxResult } from '../src/execute.ts';
import {
  BLOCK_HEADER_BYTES,
  BLOCK_ID_FLAG,
  EVIDENCE_BYTES,
  PROPOSAL_BYTES,
  VOTE_BYTES,
  VOTE_TYPE,
  ValidatorSet,
  bftTime,
  checkLightBlock,
  commitHash,
  decodeBlock,
  decodeCommit,
  decodeEvidence,
  decodeHeader,
  decodeProposal,
  decodeVote,
  encodeBlock,
  encodeCommit,
  encodeEvidence,
  encodeHeader,
  encodeProposal,
  encodeResultLeaf,
  encodeVote,
  evidenceHash,
  headerHash,
  proposalSignBytes,
  resultsHash,
  txRoot,
  validateBlock,
  verifyCommit,
  verifyCommitTrusting,
  voteSignBytes,
} from '../src/index.ts';
import type { Block, BlockValidationContext, Commit, CommitSig, CryptoBackend, DuplicateVoteEvidence, Header, Proposal, Vote } from '../src/index.ts';
import {
  FIXTURE_H1_TIME,
  FIXTURE_NIL_TIME,
  FIXTURE_OTHER_BLOCK_ID,
  FIXTURE_PRECOMMIT_TIMES,
  FIXTURE_PREVOTE_TIME,
  fixtureHeader1,
  getFixture,
} from './fixtures.ts';

const backend = createOpensslBackend();
const SIG_LEN = 19533;
const DAY_MS = 86_400_000n;

// ---------------------------------------------------------------- scaffolding

const synthKey = (n: number): Bytes => new Uint8Array(2000).fill(n);
const synthInfo = (n: number, power: bigint) => {
  const consKey = synthKey(n);
  return { address: validatorAddress(consKey), consKey, power, priority: 0n };
};
const dummySig = (): Bytes => new Uint8Array(SIG_LEN).fill(7);
const absent = (): CommitSig => ({ flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: new Uint8Array(20), timestampMs: 0n, signature: null });
const flip = (b: Bytes, at = 0): Bytes => {
  const c = Uint8Array.from(b);
  c[at] = c[at]! ^ 1;
  return c;
};

/** The four fixture validators (power 10 each) and a way to lay precommits out in the set's canonical order. */
const setup = async () => {
  const f = await getFixture();
  const consKeys = f.cons.map(consKeyOf);
  const addrs = consKeys.map(validatorAddress);
  const vals = new ValidatorSet(consKeys.map((k, i) => ({ address: addrs[i]!, consKey: k, power: 10n, priority: 0n })));
  const vi = addrs.map((a) => vals.indexOf(a)); // key i sits at validator index vi[i]
  const header1 = fixtureHeader1(f.chainId);
  const b1 = headerHash(header1);
  const sigOf = (i: number, kind: 'commit' | 'nil'): CommitSig =>
    kind === 'commit'
      ? { flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: addrs[i]!, timestampMs: FIXTURE_PRECOMMIT_TIMES[i]!, signature: f.precommits[i]! }
      : { flag: BLOCK_ID_FLAG.NIL, validatorAddress: addrs[i]!, timestampMs: FIXTURE_NIL_TIME, signature: f.nilPrecommit };
  /** A height-1 commit for B1; `layout[i]` is what key i contributed (keys not listed are ABSENT). */
  const commitOf = (layout: Record<number, 'commit' | 'nil'>): Commit => {
    const signatures: CommitSig[] = vals.validators.map(() => absent());
    for (const [k, kind] of Object.entries(layout)) signatures[vi[Number(k)]!] = sigOf(Number(k), kind);
    return { height: 1n, round: 0, blockId: b1, signatures };
  };
  const fullCommit = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit', 3: 'commit' });
  const vote = (type: 1 | 2, blockId: Bytes | null, timestampMs: bigint, signature: Bytes, key = 0): Vote => ({
    type,
    height: 1n,
    round: 0,
    blockId,
    timestampMs,
    validatorAddress: addrs[key]!,
    validatorIndex: vi[key]!,
    signature,
  });
  const evidence = (): DuplicateVoteEvidence => ({
    voteA: vote(VOTE_TYPE.PREVOTE, b1, FIXTURE_PREVOTE_TIME, f.prevoteB1),
    voteB: vote(VOTE_TYPE.PREVOTE, FIXTURE_OTHER_BLOCK_ID, FIXTURE_PREVOTE_TIME, f.prevoteOther),
    validatorPower: 10n,
    totalVotingPower: 40n,
    timestampMs: FIXTURE_H1_TIME,
  });
  const ctx2 = (o: Partial<BlockValidationContext> = {}): BlockValidationContext => ({
    chainId: f.chainId,
    height: 2n,
    lastBlockId: b1,
    lastValidators: vals,
    validators: vals,
    nextValidators: vals,
    lastAppHash: header1.appHash,
    lastResultsHash: sha256(),
    expectedProposer: vals.validators[1]!.address,
    prevTimeMs: FIXTURE_H1_TIME,
    genesisTimeMs: FIXTURE_H1_TIME - 1000n,
    maxBlockBytes: 4 * 1024 * 1024,
    evidenceMaxAgeMs: 21n * DAY_MS,
    validatorsAtHeight: (h) => (h === 1n ? vals : null),
    blockTimeAtHeight: (h) => (h === 1n ? FIXTURE_H1_TIME : null),
    ...o,
  });
  /** A valid height-2 block; derived hashes follow the body unless `header` overrides them. */
  const mkBlock = (o: { commit?: Commit | null; evidence?: DuplicateVoteEvidence[]; txs?: Bytes[]; header?: Partial<Header> } = {}): Block => {
    const lastCommit = o.commit === undefined ? fullCommit : o.commit;
    const txs = o.txs ?? [];
    const ev = o.evidence ?? [];
    const header: Header = {
      chainId: f.chainId,
      height: 2n,
      timeMs: bftTime(fullCommit, vals),
      lastBlockId: b1,
      lastCommitHash: commitHash(lastCommit),
      dataHash: txRoot(txs),
      validatorsHash: vals.hash(),
      nextValidatorsHash: vals.hash(),
      appHash: header1.appHash,
      lastResultsHash: sha256(),
      evidenceHash: evidenceHash(ev),
      proposerAddress: vals.validators[1]!.address,
      ...o.header,
    };
    return { header, txs, evidence: ev, lastCommit };
  };
  return { f, consKeys, addrs, vals, vi, header1, b1, commitOf, fullCommit, vote, evidence, ctx2, mkBlock };
};

const ruleOf = (r: { ok: boolean; reason?: string }): string | undefined => r.reason?.split(':')[0];
const reasonOf = (r: { ok: boolean; reason?: string }): string => (r.ok ? 'ok' : (r.reason ?? ''));

// ---------------------------------------------------------------- sign bytes and sizes

test('vote sign bytes bind chain id', async () => {
  const { f, b1 } = await setup();
  const other = flip(f.chainId);
  const v = { type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0, blockId: b1, timestampMs: FIXTURE_PRECOMMIT_TIMES[0]! };
  const a = voteSignBytes(f.chainId, v);
  const b = voteSignBytes(other, v);
  assert.equal(a.length, 102);
  assert.ok(!equal(a, b));
  assert.equal(a[0], 2);
  // The cached precommit verifies under the right chain id and not under another.
  const key = consKeyOf(f.cons[0]!);
  assert.equal(await consVerify(backend, key, a, CTX.cons, f.precommits[0]!), true);
  assert.equal(await consVerify(backend, key, b, CTX.cons, f.precommits[0]!), false);
  // A nil vote signs different bytes than a vote for a block, and the type is signed.
  assert.ok(!equal(a, voteSignBytes(f.chainId, { ...v, blockId: null })));
  assert.ok(!equal(a, voteSignBytes(f.chainId, { ...v, type: VOTE_TYPE.PREVOTE })));
  assert.equal(voteSignBytes(f.chainId, { ...v, blockId: null }).slice(62, 94).every((x) => x === 0), true);
  const p = { height: 1n, round: 0, polRound: -1, blockId: b1, timestampMs: 5n };
  const ps = proposalSignBytes(f.chainId, p);
  assert.equal(ps.length, 105);
  assert.equal(ps[0], 0x20);
  assert.ok(!equal(ps, proposalSignBytes(other, p)));
  assert.ok(!equal(ps, proposalSignBytes(f.chainId, { ...p, polRound: 0 })));
  assert.throws(() => voteSignBytes(f.chainId, { ...v, type: 3 as 1 }), RangeError);
  assert.throws(() => proposalSignBytes(f.chainId, { ...p, polRound: -2 }), RangeError);
});

test('encoded sizes match the layouts', async () => {
  const { header1, vote, evidence, f, b1 } = await setup();
  assert.equal(BLOCK_HEADER_BYTES, 356);
  assert.equal(encodeHeader(header1).length, BLOCK_HEADER_BYTES);
  assert.equal(encodeVote(vote(2, b1, 1n, f.precommits[0]!)).length, VOTE_BYTES);
  assert.equal(encodeEvidence(evidence()).length, EVIDENCE_BYTES);
  const p: Proposal = { height: 1n, round: 2, polRound: -1, blockId: b1, timestampMs: 3n, signature: dummySig() };
  assert.equal(encodeProposal(p).length, PROPOSAL_BYTES);
});

// ---------------------------------------------------------------- verifyCommit

test('3 of 4 equal validators commit, 2 of 4 do not', async () => {
  const { f, vals, b1, commitOf } = await setup();
  const three = await verifyCommit(backend, f.chainId, vals, b1, 1n, commitOf({ 0: 'commit', 1: 'commit', 2: 'commit' }));
  assert.deepEqual(three, { ok: true, signedPower: 30n, totalPower: 40n });
  const four = await verifyCommit(backend, f.chainId, vals, b1, 1n, commitOf({ 0: 'commit', 1: 'commit', 2: 'commit', 3: 'commit' }));
  assert.equal(four.signedPower, 40n);
  // 2 COMMIT, 1 NIL, 1 ABSENT: the NIL entry does not count.
  const two = await verifyCommit(backend, f.chainId, vals, b1, 1n, commitOf({ 1: 'commit', 2: 'commit', 0: 'nil' }));
  assert.equal(two.ok, false);
  assert.equal(two.reason, 'insufficient power');
  assert.equal(two.signedPower, 0n);
  assert.equal(two.totalPower, 40n);
});

test('exactly 2/3 of the power is not enough', async () => {
  const { f, addrs, consKeys, commitOf, b1 } = await setup();
  const three = new ValidatorSet([0, 1, 2].map((i) => ({ address: addrs[i]!, consKey: consKeys[i]!, power: 10n, priority: 0n })));
  const full = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit' });
  const entries = (keys: number[], kinds: ('commit' | 'absent')[]): Commit => ({
    ...full,
    signatures: three.validators.map((v) => {
      const k = addrs.findIndex((a) => equal(a, v.address));
      const at = keys.indexOf(k);
      return at >= 0 && kinds[at] === 'commit' ? full.signatures.find((s) => equal(s.validatorAddress, v.address))! : absent();
    }),
  });
  const two = await verifyCommit(backend, f.chainId, three, b1, 1n, entries([0, 1, 2], ['commit', 'commit', 'absent']));
  assert.deepEqual([two.ok, two.reason], [false, 'insufficient power']);
  const all = await verifyCommit(backend, f.chainId, three, b1, 1n, entries([0, 1, 2], ['commit', 'commit', 'commit']));
  assert.deepEqual(all, { ok: true, signedPower: 30n, totalPower: 30n });
});

test('a NIL entry with a good signature is accepted next to > 2/3 commit power', async () => {
  const { f, vals, b1, commitOf } = await setup();
  const r = await verifyCommit(backend, f.chainId, vals, b1, 1n, commitOf({ 1: 'commit', 2: 'commit', 3: 'commit', 0: 'nil' }));
  assert.deepEqual(r, { ok: true, signedPower: 30n, totalPower: 40n });
});

test('verifyCommit bounds parallel entries, verifies NIL entries, and keeps the first ordered failure', async () => {
  const { f, b1 } = await setup();
  const vals = new ValidatorSet(Array.from({ length: 8 }, (_, i) => synthInfo(i + 1, 1n)));
  const commit: Commit = {
    height: 1n,
    round: 0,
    blockId: b1,
    signatures: vals.validators.map((v, i) => ({
      flag: i === 0 ? BLOCK_ID_FLAG.NIL : BLOCK_ID_FLAG.COMMIT,
      validatorAddress: v.address,
      timestampMs: BigInt(i + 1),
      signature: dummySig(),
    })),
  };
  let active = 0;
  let peak = 0;
  let calls = 0;
  const delayed: CryptoBackend = {
    ...backend,
    async verify(): Promise<boolean> {
      active++;
      calls++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      active--;
      return true;
    },
  };
  const verified = await verifyCommit(delayed, f.chainId, vals, b1, 1n, commit);
  assert.deepEqual(verified, { ok: true, signedPower: 7n, totalPower: 8n });
  assert.equal(calls, 16, 'all seven COMMIT and one NIL entries need both suite checks on a valid certificate');
  assert.equal(peak, 4, 'at most four entry verifications run concurrently');

  const firstKey = vals.validators[0]!.consKey[0]!;
  const secondKey = vals.validators[1]!.consKey[0]!;
  const firstFalse: CryptoBackend = {
    ...backend,
    async verify(_algo, publicKey): Promise<boolean> {
      if (publicKey[0] === firstKey) return false;
      if (publicKey[0] === secondKey) throw new CryptoBackendError('openssl', 'ml-dsa-65', new Error('later-index-error'));
      return true;
    },
  };
  const bad = await verifyCommit(firstFalse, f.chainId, vals, b1, 1n, { ...commit, signatures: commit.signatures.map((e) => ({ ...e, flag: BLOCK_ID_FLAG.COMMIT })) });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'signature at index 0', 'an earlier bad signature takes precedence over a later backend error');

  const firstError = new Error('first-index-error');
  const errorFirst: CryptoBackend = {
    ...backend,
    async verify(_algo, publicKey): Promise<boolean> {
      if (publicKey[0] === firstKey) throw new CryptoBackendError('openssl', 'ml-dsa-65', firstError);
      if (publicKey[0] === secondKey) return false;
      return true;
    },
  };
  await assert.rejects(
    verifyCommit(errorFirst, f.chainId, vals, b1, 1n, { ...commit, signatures: commit.signatures.map((e) => ({ ...e, flag: BLOCK_ID_FLAG.COMMIT })) }),
    (error: unknown) => error instanceof CryptoBackendError && error.cause === firstError,
    'an earlier backend error propagates before a later bad signature',
  );
});

test('commit with a forged signature does not count that power', async () => {
  const { f, vals, vi, b1, commitOf } = await setup();
  const c = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit', 3: 'commit' });
  const at = vi[2]!;
  c.signatures[at] = { ...c.signatures[at]!, signature: flip(c.signatures[at]!.signature!, 100) };
  const r = await verifyCommit(backend, f.chainId, vals, b1, 1n, c);
  assert.equal(r.ok, false);
  assert.equal(r.reason, `signature at index ${at}`);
  assert.equal(r.signedPower, 0n);
  // Every present signature must be valid, including NIL.
  const n = commitOf({ 1: 'commit', 2: 'commit', 3: 'commit', 0: 'nil' });
  const nat = vi[0]!;
  n.signatures[nat] = { ...n.signatures[nat]!, signature: flip(n.signatures[nat]!.signature!, 5) };
  assert.equal((await verifyCommit(backend, f.chainId, vals, b1, 1n, n)).reason, `signature at index ${nat}`);
  // A COMMIT entry whose timestamp was changed no longer matches its signature.
  const t = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit' });
  const tat = vi[1]!;
  t.signatures[tat] = { ...t.signatures[tat]!, timestampMs: t.signatures[tat]!.timestampMs + 1n };
  assert.equal((await verifyCommit(backend, f.chainId, vals, b1, 1n, t)).reason, `signature at index ${tat}`);
});

test('commit with a wrong height, block id or entry count is rejected before any signature', async () => {
  const { f, vals, b1, fullCommit } = await setup();
  assert.equal((await verifyCommit(backend, f.chainId, vals, b1, 2n, fullCommit)).reason, 'height');
  assert.equal((await verifyCommit(backend, f.chainId, vals, flip(b1), 1n, fullCommit)).reason, 'block id');
  const short = { ...fullCommit, signatures: fullCommit.signatures.slice(1) };
  assert.equal((await verifyCommit(backend, f.chainId, vals, b1, 1n, short)).reason, 'signature count');
});

test('commit listing a validator twice counts its power once', async () => {
  const { f, vals, b1, commitOf } = await setup();
  // Validator 0's entry repeated at index 1: the entry's address is not index 1's validator.
  const c = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit', 3: 'commit' });
  c.signatures[1] = { ...c.signatures[0]! };
  const r = await verifyCommit(backend, f.chainId, vals, b1, 1n, c);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'address at index 1');
  assert.equal(r.signedPower, 0n);
});

test('verifyCommitTrusting counts an address once and matches by address', async () => {
  const { f, vals, vi, addrs, commitOf, consKeys } = await setup();
  // Four entries of validator 0: its power counts once.
  const base = commitOf({ 0: 'commit' });
  const e0 = base.signatures[vi[0]!]!;
  const dup: Commit = { ...base, signatures: [e0, e0, e0, e0] };
  const r = await verifyCommitTrusting(backend, f.chainId, vals, dup);
  assert.equal(r.signedPower, 10n);
  assert.equal(r.totalPower, 40n);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient trusted power');
  // Exactly 1/3 of the trusted power passes (3 trusted validators of power 10, one signed).
  const three = new ValidatorSet([0, 1, 2].map((i) => ({ address: addrs[i]!, consKey: consKeys[i]!, power: 10n, priority: 0n })));
  const exact = await verifyCommitTrusting(backend, f.chainId, three, { ...base, signatures: [e0] });
  assert.deepEqual(exact, { ok: true, signedPower: 10n, totalPower: 30n });
  // Less than 1/3 fails (total 31).
  const heavy = new ValidatorSet([0, 1, 2].map((i) => ({ address: addrs[i]!, consKey: consKeys[i]!, power: i === 2 ? 11n : 10n, priority: 0n })));
  const less = await verifyCommitTrusting(backend, f.chainId, heavy, { ...base, signatures: [e0] });
  assert.equal(less.ok, false);
  assert.equal(less.signedPower, 10n);
  // Unknown addresses (key 3 is not trusted) add nothing; a forged signature adds nothing.
  const full = commitOf({ 0: 'commit', 1: 'commit', 3: 'commit' });
  const forged = { ...e0, signature: flip(e0.signature!, 9) };
  const rest = full.signatures.filter((s) => s.flag === BLOCK_ID_FLAG.COMMIT && !equal(s.validatorAddress, addrs[0]!));
  const mixed = await verifyCommitTrusting(backend, f.chainId, three, { ...full, signatures: [forged, ...rest] });
  assert.equal(mixed.signedPower, 10n); // only key 1
  assert.equal(mixed.ok, true);
  // A custom trust level and its bounds.
  assert.equal((await verifyCommitTrusting(backend, f.chainId, three, { ...base, signatures: [e0] }, 2n, 3n)).ok, false);
  await assert.rejects(verifyCommitTrusting(backend, f.chainId, three, base, 0n, 3n), RangeError);
  await assert.rejects(verifyCommitTrusting(backend, f.chainId, three, base, 4n, 3n), RangeError);
});

test('a backend failure propagates out of commit and block verification', async () => {
  const { f, vals, b1, fullCommit, mkBlock, ctx2 } = await setup();
  const boom = new Error('boom');
  const broken = createOpensslBackend({
    verifyImpl: (() => {
      throw boom;
    }) as unknown as typeof cryptoVerify,
  });
  await assert.rejects(verifyCommit(broken, f.chainId, vals, b1, 1n, fullCommit), CryptoBackendError);
  await assert.rejects(verifyCommitTrusting(broken, f.chainId, vals, fullCommit), CryptoBackendError);
  await assert.rejects(validateBlock(broken, mkBlock(), ctx2()), CryptoBackendError);
});

// ---------------------------------------------------------------- validator set

test('proposer frequency follows power', () => {
  const set = new ValidatorSet([synthInfo(1, 1n), synthInfo(2, 1n), synthInfo(3, 2n)]);
  const counts = new Map<number, number>();
  let cur = set;
  for (let i = 0; i < 400; i++) {
    const k = cur.proposer().consKey[0]!;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    cur = cur.advance();
  }
  assert.deepEqual([counts.get(1), counts.get(2), counts.get(3)], [100, 100, 200]);
  // advance(n) equals n single steps, and proposer() does not mutate.
  assert.deepEqual(set.advance(7).toJSON(), set.advance(3).advance(4).toJSON());
  assert.deepEqual(
    set.toJSON().validators.map((v) => v.priority),
    ['0', '0', '0'],
  );
  assert.throws(() => set.advance(-1), RangeError);
  assert.throws(() => set.advance(1.5), RangeError);
});

test('validator set order, lookup and constructor checks', () => {
  const a = synthInfo(1, 5n);
  const b = synthInfo(2, 9n);
  const c = synthInfo(3, 5n);
  const s = new ValidatorSet([a, b, c]);
  assert.equal(s.validators[0]!.power, 9n);
  assert.equal(s.totalPower(), 19n);
  assert.equal(s.indexOf(b.address), 0);
  assert.equal(s.indexOf(new Uint8Array(20)), -1);
  assert.equal(s.byAddress(new Uint8Array(20)), null);
  assert.ok(equal(s.byAddress(b.address)!.consKey, b.consKey));
  // Among equal powers the smaller address (compared as unsigned bytes) comes first.
  const [first, second] = [s.validators[1]!.address, s.validators[2]!.address];
  let cmp = 0;
  for (let i = 0; i < 20 && cmp === 0; i++) cmp = first[i]! - second[i]!;
  assert.ok(cmp < 0);
  assert.throws(() => new ValidatorSet([]), RangeError);
  assert.throws(() => new ValidatorSet([{ ...a, consKey: new Uint8Array(10) }]), RangeError);
  assert.throws(() => new ValidatorSet([{ ...a, address: new Uint8Array(20) }]), RangeError);
  assert.throws(() => new ValidatorSet([{ ...a, power: 0n }]), RangeError);
  assert.throws(() => new ValidatorSet([{ ...a, power: 1n << 64n }]), RangeError);
  assert.throws(() => new ValidatorSet([a, a]), RangeError);
  // The hash covers keys and powers, not priorities.
  assert.ok(equal(s.hash(), s.advance(2).hash()));
  assert.ok(!equal(s.hash(), new ValidatorSet([a, b, { ...c, power: 6n }]).hash()));
});

test('withUpdates: new validator priority, removal, unknown removal, empty result, duplicates', () => {
  const base = new ValidatorSet([synthInfo(1, 1n), synthInfo(2, 1n), synthInfo(3, 2n)]);
  const add = base.withUpdates([{ consKey: synthKey(4), power: 4n }]);
  // T = 8 before removals: entry priority -(8 + 1) = -9; center: floor(-9 / 4) = -3.
  const byKey = (s: ValidatorSet, n: number) => s.validators.find((v) => v.consKey[0] === n)!;
  assert.equal(byKey(add, 4).priority, -6n);
  assert.equal(byKey(add, 1).priority, 3n);
  assert.equal(add.totalPower(), 8n);
  assert.equal(add.validators[0]!.consKey[0], 4); // power 4 sorts first
  // A power change keeps the priority; a removal drops the entry.
  const moved = base.advance(2);
  const changed = moved.withUpdates([
    { consKey: synthKey(3), power: 3n },
    { consKey: synthKey(1), power: 0n },
  ]);
  assert.equal(changed.validators.length, 2);
  assert.equal(changed.totalPower(), 4n);
  assert.equal(byKey(changed, 3).power, 3n);
  assert.throws(() => base.withUpdates([{ consKey: synthKey(9), power: 0n }]), RangeError);
  assert.throws(
    () =>
      base.withUpdates([
        { consKey: synthKey(1), power: 0n },
        { consKey: synthKey(2), power: 0n },
        { consKey: synthKey(3), power: 0n },
      ]),
    RangeError,
  );
  assert.throws(
    () =>
      base.withUpdates([
        { consKey: synthKey(1), power: 2n },
        { consKey: synthKey(1), power: 3n },
      ]),
    RangeError,
  );
  // The original set is untouched.
  assert.equal(base.validators.length, 3);
  assert.equal(base.totalPower(), 4n);
  // Rescale: priorities spread wider than 2 x total are divided back in.
  const wide = new ValidatorSet([
    { ...synthInfo(1, 1n), priority: 1000n },
    { ...synthInfo(2, 1n), priority: -1000n },
  ]);
  const ps = wide.withUpdates([]).validators.map((v) => v.priority);
  assert.ok(ps.every((p) => p >= -4n && p <= 4n), `rescaled priorities ${ps.join(',')}`);
});

test('validator set JSON round trip and strictness', () => {
  const s = new ValidatorSet([synthInfo(1, 1n), synthInfo(2, 1n), synthInfo(3, 2n)]).advance(5);
  const text = JSON.stringify(s);
  const back = ValidatorSet.fromJSON(JSON.parse(text));
  assert.equal(JSON.stringify(back), text);
  assert.ok(equal(back.hash(), s.hash()));
  assert.deepEqual(
    back.validators.map((v) => v.priority),
    s.validators.map((v) => v.priority),
  );
  assert.ok(s.validators.some((v) => v.priority < 0n));
  type J = ReturnType<ValidatorSet['toJSON']>;
  const mutate = (f: (o: J) => unknown) => ValidatorSet.fromJSON(f(JSON.parse(text) as J));
  const first = (o: J) => o.validators[0]!;
  assert.throws(() => ValidatorSet.fromJSON(null), TypeError);
  assert.throws(() => ValidatorSet.fromJSON({}), TypeError);
  assert.throws(() => mutate((o) => ({ ...o, extra: 1 })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), extra: 1 }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ address: first(o).address }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), address: first(o).address.toUpperCase() }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), address: first(o).address.slice(1) }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), power: '01' }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), power: 2 }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), priority: '1.5' }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), priority: '-0' }] })), TypeError);
  assert.throws(() => mutate((o) => ({ validators: [{ ...first(o), power: '0' }] })), RangeError);
  assert.throws(() => mutate(() => ({ validators: [] })), RangeError);
});

// ---------------------------------------------------------------- bft time

test('bft time uses a strict majority of the power voting for the block', () => {
  const entry = (t: bigint): CommitSig => ({ flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: new Uint8Array(20), timestampMs: t, signature: dummySig() });
  const mk = (sigs: CommitSig[]): Commit => ({ height: 1n, round: 0, blockId: new Uint8Array(32), signatures: sigs });
  // At exactly half of the power, the next timestamp is the median.
  const a = new ValidatorSet([synthInfo(1, 1n), synthInfo(2, 1n), synthInfo(3, 2n)]);
  const timeOfA: Record<number, bigint> = { 1: 10n, 2: 20n, 3: 30n };
  assert.equal(bftTime(mk(a.validators.map((v) => entry(timeOfA[v.consKey[0]!]!))), a), 30n);

  const odd = new ValidatorSet([synthInfo(1, 1n), synthInfo(2, 1n), synthInfo(3, 1n)]);
  assert.equal(bftTime(mk(odd.validators.map((v) => entry(timeOfA[v.consKey[0]!]!))), odd), 20n);
  // Powers 33, 40, 27 at times 1, 2, 3 give 2.
  const b = new ValidatorSet([synthInfo(1, 33n), synthInfo(2, 40n), synthInfo(3, 27n)]);
  const timeOfB: Record<number, bigint> = { 1: 1n, 2: 2n, 3: 3n };
  assert.equal(bftTime(mk(b.validators.map((v) => entry(timeOfB[v.consKey[0]!]!))), b), 2n);
  const c = new ValidatorSet([synthInfo(1, 5n), synthInfo(2, 5n), synthInfo(3, 1n), synthInfo(4, 1n)]);
  const nil: CommitSig = { ...entry(20n), flag: BLOCK_ID_FLAG.NIL };
  const votes = [entry(10n), entry(30n), nil, absent()];
  assert.equal(bftTime(mk(c.validators.map((v) => votes[v.consKey[0]! - 1]!)), c), 30n);
  assert.throws(() => bftTime(mk([absent(), nil, absent(), absent()]), c), RangeError);
  assert.throws(() => bftTime(mk([entry(1n)]), b), RangeError);
  assert.throws(() => bftTime(mk([absent(), absent(), absent()]), b), RangeError);
});

// ---------------------------------------------------------------- codec

test('header hash changes when any field changes', async () => {
  const { header1 } = await setup();
  const base = headerHash(header1);
  assert.equal(base.length, 32);
  assert.deepEqual(decodeHeader(encodeHeader(header1)), header1);
  for (const key of Object.keys(header1) as (keyof Header)[]) {
    const v = header1[key];
    const mutated = { ...header1, [key]: typeof v === 'bigint' ? v + 1n : flip(v) } as Header;
    assert.ok(!equal(headerHash(mutated), base), `field ${key}`);
  }
  assert.throws(() => encodeHeader({ ...header1, appHash: new Uint8Array(32) }), RangeError);
  assert.throws(() => encodeHeader({ ...header1, proposerAddress: new Uint8Array(21) }), RangeError);
});

test('block round-trips through codec', async () => {
  const { f, b1, commitOf, evidence, mkBlock } = await setup();
  const commit = commitOf({ 0: 'nil', 1: 'commit', 2: 'commit' }); // one ABSENT, one NIL, two COMMIT
  assert.deepEqual(commit.signatures.map((s) => s.flag).sort((x, y) => x - y), [1, 2, 2, 3]);
  const block = mkBlock({ commit, evidence: [evidence()], txs: [Uint8Array.of(1, 2, 3), new Uint8Array(0), new Uint8Array(300).fill(9)] });
  const bytes = encodeBlock(block);
  const back = decodeBlock(bytes);
  assert.deepEqual(back, block);
  assert.ok(equal(encodeBlock(back), bytes));
  // Genesis shape: no lastCommit.
  const first = mkBlock({ commit: null });
  assert.deepEqual(decodeBlock(encodeBlock(first)), first);
  // Smaller pieces.
  const e = evidence();
  assert.deepEqual(decodeEvidence(encodeEvidence(e)), e);
  assert.deepEqual(decodeCommit(encodeCommit(commit)), commit);
  const v = e.voteA;
  assert.deepEqual(decodeVote(encodeVote(v)), v);
  const nilVote: Vote = { ...v, blockId: null };
  assert.deepEqual(decodeVote(encodeVote(nilVote)), nilVote);
  for (const polRound of [-1, 0, 7]) {
    const p: Proposal = { height: 9n, round: 3, polRound, blockId: b1, timestampMs: 11n, signature: f.precommits[0]! };
    assert.deepEqual(decodeProposal(encodeProposal(p)), p);
  }
});

test('decoders reject truncated, trailing and non-canonical input', async () => {
  const { f, b1, commitOf, evidence, mkBlock } = await setup();
  const commit = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit' });
  const bytes = encodeBlock(mkBlock({ commit, evidence: [evidence()] }));
  assert.throws(() => decodeBlock(bytes.slice(0, bytes.length - 1)), DecodeError);
  assert.throws(() => decodeBlock(bytes.slice(0, 100)), DecodeError);
  assert.throws(() => decodeBlock(concat(bytes, Uint8Array.of(0))), DecodeError);
  const hdr = encodeHeader(fixtureHeader1(f.chainId));
  assert.throws(() => decodeHeader(hdr.slice(1)), DecodeError);
  assert.throws(() => decodeHeader(concat(hdr, Uint8Array.of(0))), DecodeError);
  // hasLastCommit must be 0 or 1.
  const badFlag = Uint8Array.from(encodeBlock(mkBlock({ commit: null })));
  badFlag[badFlag.length - 1] = 2;
  assert.throws(() => decodeBlock(badFlag), DecodeError);
  // Non-canonical ABSENT entries: a non-zero address byte, a non-zero timestamp, a flag outside 1..3.
  const cb = encodeCommit(commit);
  let at = 8 + 4 + 32 + 4;
  let absentAt = -1;
  for (const s of commit.signatures) {
    if (s.flag === BLOCK_ID_FLAG.ABSENT) {
      absentAt = at;
      break;
    }
    at += 29 + SIG_LEN;
  }
  assert.ok(absentAt > 0);
  const withAddr = Uint8Array.from(cb);
  withAddr[absentAt + 1] = 1;
  assert.throws(() => decodeCommit(withAddr), DecodeError);
  const withTime = Uint8Array.from(cb);
  withTime[absentAt + 21 + 7] = 1;
  assert.throws(() => decodeCommit(withTime), DecodeError);
  const badFlagByte = Uint8Array.from(cb);
  badFlagByte[absentAt] = 4;
  assert.throws(() => decodeCommit(badFlagByte), DecodeError);
  // A huge entry count fails on the short read instead of allocating.
  const hugeCount = Uint8Array.from(cb);
  new DataView(hugeCount.buffer).setUint32(8 + 4 + 32, 0xffffffff);
  assert.throws(() => decodeCommit(hugeCount), DecodeError);
  // Votes: type, nil flag, and a nil vote that carries a block id.
  const vb = encodeVote(evidence().voteA);
  const badType = Uint8Array.from(vb);
  badType[0] = 3;
  assert.throws(() => decodeVote(badType), DecodeError);
  const badNil = Uint8Array.from(vb);
  badNil[13] = 2;
  assert.throws(() => decodeVote(badNil), DecodeError);
  const nilWithId = Uint8Array.from(vb);
  nilWithId[13] = 1; // flagged nil, but the 32 bytes hold the block id
  assert.throws(() => decodeVote(nilWithId), DecodeError);
  // Proposal polRound below -1, and a short proposal.
  const pb = encodeProposal({ height: 1n, round: 0, polRound: -1, blockId: b1, timestampMs: 1n, signature: dummySig() });
  const low = Uint8Array.from(pb);
  new DataView(low.buffer).setUint32(12, 0xfffffffe);
  assert.throws(() => decodeProposal(low), DecodeError);
  assert.throws(() => decodeProposal(pb.slice(0, pb.length - 1)), DecodeError);
});

test('encoders reject out-of-range values', async () => {
  const { b1, commitOf, evidence } = await setup();
  const c = commitOf({ 0: 'commit' });
  const entry = c.signatures.find((s) => s.flag === BLOCK_ID_FLAG.COMMIT)!;
  assert.throws(() => encodeCommit({ ...c, signatures: [{ ...entry, signature: null }] }), RangeError);
  assert.throws(() => encodeCommit({ ...c, signatures: [{ ...entry, flag: BLOCK_ID_FLAG.NIL, signature: null }] }), RangeError);
  assert.throws(() => encodeCommit({ ...c, signatures: [{ ...absent(), timestampMs: 1n }] }), RangeError);
  assert.throws(() => encodeCommit({ ...c, signatures: [{ ...entry, flag: 9 as 1 }] }), RangeError);
  assert.throws(() => encodeCommit({ ...c, blockId: new Uint8Array(31) }), RangeError);
  assert.throws(() => encodeVote({ ...evidence().voteA, signature: new Uint8Array(10) }), RangeError);
  assert.throws(() => encodeVote({ ...evidence().voteA, round: -1 }), RangeError);
  assert.throws(() => encodeProposal({ height: 1n, round: 0, polRound: -2, blockId: b1, timestampMs: 1n, signature: dummySig() }), RangeError);
});

test('receipt result leaf preserves the existing results commitment and zero-ID rule', () => {
  const r: TxResult = { txId: new Uint8Array(48).fill(1), code: 'OK', fee: 5n, weight: 7n };
  const expected = Buffer.from('01'.repeat(48) + '024f4b' + '00'.repeat(15) + '05' + '00'.repeat(7) + '07', 'hex');
  assert.ok(equal(encodeResultLeaf(r), expected));
  assert.ok(equal(resultsHash([r]), sha256(Uint8Array.of(0), expected)));
  expected.fill(0, 0, 48);
  assert.ok(equal(encodeResultLeaf({ ...r, txId: new Uint8Array() }), expected));
});

test('transaction root, commit hash, evidence hash and results hash', async () => {
  const { fullCommit, evidence } = await setup();
  assert.ok(equal(txRoot([]), sha256()));
  assert.ok(equal(evidenceHash([]), sha256()));
  assert.ok(equal(commitHash(null), sha256()));
  assert.ok(equal(resultsHash([]), sha256()));
  assert.ok(!equal(txRoot([Uint8Array.of(1)]), txRoot([Uint8Array.of(2)])));
  assert.ok(equal(commitHash(fullCommit), sha256(encodeCommit(fullCommit))));
  assert.equal(evidenceHash([evidence()]).length, 32);
  const r: TxResult = { txId: new Uint8Array(48).fill(1), code: 'OK', fee: 5n, weight: 7n };
  const base = resultsHash([r]);
  assert.ok(!equal(base, resultsHash([{ ...r, fee: 6n }])));
  assert.ok(!equal(base, resultsHash([{ ...r, weight: 8n }])));
  assert.ok(!equal(base, resultsHash([{ ...r, code: 'E_FEE' }])));
  assert.ok(!equal(base, resultsHash([{ ...r, txId: new Uint8Array(48).fill(2) }])));
  // A transaction that did not decode has an empty txId; it hashes like 48 zero bytes.
  assert.ok(equal(resultsHash([{ ...r, txId: new Uint8Array(0) }]), resultsHash([{ ...r, txId: new Uint8Array(48) }])));
  assert.throws(() => resultsHash([{ ...r, txId: new Uint8Array(47) }]), RangeError);
});

// ---------------------------------------------------------------- validateBlock

test('validateBlock accepts a valid block and the genesis-height block', async () => {
  const { vals, header1, ctx2, mkBlock, evidence } = await setup();
  assert.deepEqual(await validateBlock(backend, mkBlock(), ctx2()), { ok: true });
  assert.deepEqual(await validateBlock(backend, mkBlock({ evidence: [evidence()], txs: [Uint8Array.of(1)] }), ctx2()), { ok: true });
  // Height 1: no lastCommit, the time is the genesis time.
  const genesisTime = 1_650_000_000_000n;
  const first: Block = {
    header: { ...header1, timeMs: genesisTime, validatorsHash: vals.hash(), nextValidatorsHash: vals.hash(), proposerAddress: vals.validators[0]!.address },
    txs: [],
    evidence: [],
    lastCommit: null,
  };
  const ctx1 = ctx2({
    height: 1n,
    lastBlockId: new Uint8Array(32),
    lastValidators: null,
    genesisTimeMs: genesisTime,
    prevTimeMs: 0n,
    expectedProposer: vals.validators[0]!.address,
  });
  assert.deepEqual(await validateBlock(backend, first, ctx1), { ok: true });
  assert.equal(ruleOf(await validateBlock(backend, { ...first, header: { ...first.header, timeMs: genesisTime + 1n } }, ctx1)), 'time');
  // A lastCommit at height 1 is refused (the header hash is made to follow it).
  const withCommit = { ...first, lastCommit: mkBlock().lastCommit };
  withCommit.header = { ...first.header, lastCommitHash: commitHash(withCommit.lastCommit) };
  assert.equal(reasonOf(await validateBlock(backend, withCommit, ctx1)), 'last commit: not empty at height 1');
});

test('validateBlock rejects wrong appHash / validatorsHash / nextValidatorsHash / time / proposer', async () => {
  const { vals, b1, ctx2, mkBlock } = await setup();
  const good = mkBlock();
  const withHeader = (h: Partial<Header>): Block => ({ ...good, header: { ...good.header, ...h } });
  const cases: [string, Partial<Header>][] = [
    ['chain id', { chainId: flip(good.header.chainId) }],
    ['height', { height: 3n }],
    ['last block id', { lastBlockId: flip(b1) }],
    ['last commit hash', { lastCommitHash: flip(good.header.lastCommitHash) }],
    ['data hash', { dataHash: flip(good.header.dataHash) }],
    ['evidence hash', { evidenceHash: flip(good.header.evidenceHash) }],
    ['validators hash', { validatorsHash: flip(vals.hash()) }],
    ['next validators hash', { nextValidatorsHash: flip(vals.hash()) }],
    ['app hash', { appHash: flip(good.header.appHash) }],
    ['last results hash', { lastResultsHash: flip(good.header.lastResultsHash) }],
    ['proposer', { proposerAddress: flip(good.header.proposerAddress) }],
    ['time', { timeMs: good.header.timeMs + 1n }],
  ];
  for (const [rule, change] of cases) {
    const r = await validateBlock(backend, withHeader(change), ctx2());
    assert.deepEqual([rule, r.ok, ruleOf(r)], [rule, false, rule]);
  }
  // Time must also be later than the previous block, even when it equals the BFT time.
  const late = await validateBlock(backend, good, ctx2({ prevTimeMs: good.header.timeMs }));
  assert.equal(reasonOf(late), 'time: not after the previous block');
  // The expectations come from the context.
  assert.equal(ruleOf(await validateBlock(backend, good, ctx2({ expectedProposer: vals.validators[2]!.address }))), 'proposer');
  assert.equal(ruleOf(await validateBlock(backend, good, ctx2({ lastAppHash: new Uint8Array(48) }))), 'app hash');
  assert.equal(ruleOf(await validateBlock(backend, good, ctx2({ nextValidators: vals.withUpdates([{ consKey: synthKey(5), power: 1n }]) }))), 'next validators hash');
  assert.equal(ruleOf(await validateBlock(backend, good, ctx2({ lastResultsHash: flip(sha256()) }))), 'last results hash');
  // The data hash must follow the transactions.
  assert.equal(ruleOf(await validateBlock(backend, { ...good, txs: [Uint8Array.of(1)] }, ctx2())), 'data hash');
});

test('validateBlock rejects a lastCommit without +2/3 and fabricated evidence', async () => {
  const { commitOf, ctx2, mkBlock, evidence } = await setup();
  // Two of four commit: below 2/3, with the header's lastCommitHash following the body.
  assert.equal(reasonOf(await validateBlock(backend, mkBlock({ commit: commitOf({ 0: 'commit', 1: 'commit' }) }), ctx2())), 'last commit: insufficient power');
  // Missing lastCommit above height 1, and a missing lastValidators.
  assert.equal(reasonOf(await validateBlock(backend, mkBlock({ commit: null }), ctx2())), 'last commit: missing');
  assert.equal(reasonOf(await validateBlock(backend, mkBlock(), ctx2({ lastValidators: null }))), 'last commit: missing');
  // A forged commit signature.
  const c = commitOf({ 0: 'commit', 1: 'commit', 2: 'commit', 3: 'commit' });
  c.signatures[3] = { ...c.signatures[3]!, signature: flip(c.signatures[3]!.signature!, 3) };
  assert.equal(reasonOf(await validateBlock(backend, mkBlock({ commit: c }), ctx2())), 'last commit: signature at index 3');

  const ev = evidence();
  const detail = async (e: DuplicateVoteEvidence[], o: Partial<BlockValidationContext> = {}) => reasonOf(await validateBlock(backend, mkBlock({ evidence: e }), ctx2(o)));
  assert.equal(await detail([ev]), 'ok');
  // Forged: a flipped signature byte.
  assert.equal(await detail([{ ...ev, voteB: { ...ev.voteB, signature: flip(ev.voteB.signature, 50) } }]), 'evidence 0: signature');
  // Fabricated: signatures that were never produced by the validator.
  const fake = { ...ev, voteA: { ...ev.voteA, signature: new Uint8Array(SIG_LEN) }, voteB: { ...ev.voteB, signature: new Uint8Array(SIG_LEN) } };
  assert.equal(await detail([fake]), 'evidence 0: signature');
  // Same block: the same vote twice (nil only equals nil).
  assert.equal(await detail([{ ...ev, voteB: { ...ev.voteA } }]), 'evidence 0: same block');
  // The maximum age is inclusive, measured against the validated block time.
  const evidenceAge = mkBlock().header.timeMs - ev.timestampMs;
  assert.equal(await detail([ev], { evidenceMaxAgeMs: evidenceAge }), 'ok');
  assert.equal(await detail([ev], { evidenceMaxAgeMs: evidenceAge - 1n }), 'evidence 0: expired');
  // Wrong time: the evidence time differs from the committed block time at that height.
  assert.equal(await detail([{ ...ev, timestampMs: ev.timestampMs + 1n }]), 'evidence 0: time');
  assert.equal(await detail([ev], { blockTimeAtHeight: () => null }), 'evidence 0: time');
  // The other rules.
  assert.equal(await detail([{ ...ev, voteB: { ...ev.voteB, round: 1 } }]), 'evidence 0: vote mismatch');
  assert.equal(await detail([{ ...ev, voteB: { ...ev.voteB, validatorAddress: flip(ev.voteB.validatorAddress) } }]), 'evidence 0: validator mismatch');
  assert.equal(await detail([{ ...ev, voteA: { ...ev.voteA, height: 2n }, voteB: { ...ev.voteB, height: 2n } }]), 'evidence 0: future');
  assert.equal(await detail([ev], { validatorsAtHeight: () => null }), 'evidence 0: unknown validator');
  assert.equal(await detail([{ ...ev, voteA: { ...ev.voteA, validatorIndex: 3 - ev.voteA.validatorIndex } }]), 'evidence 0: unknown validator');
  assert.equal(await detail([{ ...ev, validatorPower: 11n }]), 'evidence 0: power');
  assert.equal(await detail([{ ...ev, totalVotingPower: 41n }]), 'evidence 0: power');
  assert.equal(await detail([ev, ev]), 'evidence 1: duplicate');
  // The failing item is named by its position.
  assert.equal(await detail([ev, { ...ev, voteB: { ...ev.voteA } }]), 'evidence 1: same block');
});

test('validateBlock rejects a block above maxBlockBytes counting lastCommit and evidence', async () => {
  const { ctx2, mkBlock, evidence } = await setup();
  const block = mkBlock({ evidence: [evidence()], txs: [new Uint8Array(100).fill(3)] });
  const size = encodeBlock(block).length;
  assert.deepEqual(await validateBlock(backend, block, ctx2({ maxBlockBytes: size })), { ok: true });
  assert.deepEqual(await validateBlock(backend, block, ctx2({ maxBlockBytes: size - 1 })), { ok: false, reason: 'block size' });
  // The header plus the transactions would meet a limit that the whole block does not.
  const headerAndTxs = BLOCK_HEADER_BYTES + 4 + (4 + 100) + 4;
  assert.ok(headerAndTxs < size - 1000);
  assert.deepEqual(await validateBlock(backend, block, ctx2({ maxBlockBytes: headerAndTxs })), { ok: false, reason: 'block size' });
  // The evidence bytes are counted: without it the same limit passes.
  const without = mkBlock({ txs: [new Uint8Array(100).fill(3)] });
  const sizeWithout = encodeBlock(without).length;
  assert.equal(size - sizeWithout, EVIDENCE_BYTES);
  assert.deepEqual(await validateBlock(backend, without, ctx2({ maxBlockBytes: sizeWithout })), { ok: true });
  assert.deepEqual(await validateBlock(backend, block, ctx2({ maxBlockBytes: sizeWithout })), { ok: false, reason: 'block size' });
});

test('validateBlock throws for an in-memory block that cannot be encoded and gives no verdict', async () => {
  const { ctx2, mkBlock } = await setup();
  const block = mkBlock();
  await assert.rejects(validateBlock(backend, { ...block, header: { ...block.header, appHash: new Uint8Array(3) } }, ctx2()), RangeError);
});

test('a block of 100k one-byte transactions round-trips and validates from a deep stack', async () => {
  const { ctx2, mkBlock } = await setup();
  const txs = Array.from({ length: 100_000 }, (_, i) => Uint8Array.of(i & 0xff));
  const block = mkBlock({ txs });
  const bytes = encodeBlock(block);
  assert.equal(decodeBlock(bytes).txs.length, 100_000);
  assert.ok(equal(encodeBlock(decodeBlock(bytes)), bytes));
  const deep = (n: number, f: () => Promise<unknown>): Promise<unknown> => (n === 0 ? f() : deep(n - 1, f));
  const ok = (await deep(5000, () => validateBlock(backend, block, ctx2()))) as { ok: boolean; reason?: string };
  assert.deepEqual(ok, { ok: true });
  const wrong = (await deep(5000, () => validateBlock(backend, { ...block, header: { ...block.header, appHash: new Uint8Array(48) } }, ctx2()))) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(ruleOf(wrong), 'app hash');
});

test('validator set total power is bounded by u64', () => {
  const half = 1n << 63n;
  assert.doesNotThrow(() => new ValidatorSet([synthInfo(1, half), synthInfo(2, half - 1n)]));
  assert.equal(new ValidatorSet([synthInfo(1, half), synthInfo(2, half - 1n)]).totalPower(), (1n << 64n) - 1n);
  assert.throws(() => new ValidatorSet([synthInfo(1, half), synthInfo(2, half)]), RangeError);
  const near = new ValidatorSet([synthInfo(1, half), synthInfo(2, half - 1n)]);
  assert.throws(() => near.withUpdates([{ consKey: synthKey(3), power: 1n }]), RangeError);
});

// ---------------------------------------------------------------- light block

test('checkLightBlock names the first mismatch', async () => {
  const { f, vals, header1 } = await setup();
  const next = vals.withUpdates([{ consKey: synthKey(6), power: 3n }]);
  const header: Header = { ...header1, validatorsHash: vals.hash(), nextValidatorsHash: next.hash() };
  const commit: Commit = { height: 1n, round: 0, blockId: headerHash(header), signatures: [absent()] };
  const lb = { header, commit, validators: vals, nextValidators: next };
  assert.equal(checkLightBlock(lb, f.chainId), null);
  assert.equal(checkLightBlock(lb, flip(f.chainId)), 'chain id');
  assert.equal(checkLightBlock({ ...lb, commit: { ...commit, height: 2n } }, f.chainId), 'commit height');
  assert.equal(checkLightBlock({ ...lb, commit: { ...commit, blockId: flip(commit.blockId) } }, f.chainId), 'commit block id');
  assert.equal(checkLightBlock({ ...lb, validators: next }, f.chainId), 'validators hash');
  assert.equal(checkLightBlock({ ...lb, nextValidators: vals }, f.chainId), 'next validators hash');
  // With several mismatches the earlier name wins.
  assert.equal(checkLightBlock({ ...lb, validators: next, nextValidators: vals, commit: { ...commit, height: 5n } }, f.chainId), 'commit height');
});
