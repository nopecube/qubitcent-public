import assert from 'node:assert/strict';
import { verify as cryptoVerify } from 'node:crypto';
import { test } from 'node:test';
import { equal } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import {
  BLOCK_ID_FLAG,
  CryptoBackendError,
  DEFAULT_PARAMS,
  LightClient,
  LightClientError,
  ValidatorSet,
  accountIdOf,
  accountProof,
  agreeTrustRoot,
  appHashOf,
  checkLightBlock,
  decodeCommit,
  decodeHeader,
  encodeCommit,
  encodeHeader,
  headerHash,
  verifyAccountProof,
  verifyCommitTrusting,
} from '../src/index.ts';
import type { Header, LightBlock, LightClientOptions, LightProvider, TrustRoot } from '../src/index.ts';
import { lightTime, policyOf } from './fixtures.ts';
import { buildLightChain, lightChainState } from './light-chain.ts';
import type { LightChain } from './light-chain.ts';

const backend = createOpensslBackend();
const DAY_MS = 86_400_000n;
const TRUST_PERIOD = DEFAULT_PARAMS.trustPeriodMs; // 14 days
const DRIFT = 10_000n; // the default maxClockDriftMs

// ---------------------------------------------------------------- scaffolding

/** What a provider hands over after the wire: strictly decoded header and commit, sets through strict JSON. */
const strict = (lb: LightBlock): LightBlock => ({
  header: decodeHeader(encodeHeader(lb.header)),
  commit: decodeCommit(encodeCommit(lb.commit)),
  validators: ValidatorSet.fromJSON(lb.validators.toJSON()),
  nextValidators: ValidatorSet.fromJSON(lb.nextValidators.toJSON()),
});

interface Serve {
  /** Every requested height ('latest' as the chain's top) in request order. */
  log?: bigint[];
  /** A replacement block for a height (fault cases); undefined serves the honest block. */
  serve?: (h: bigint) => LightBlock | undefined;
  /** When true, every request throws. Read per request, so a test can flip it. */
  down?: boolean;
  /** Called with each requested height before it is answered. */
  onAsk?: (h: bigint) => void;
}

const provider = (id: string, chain: LightChain, o: Serve = {}): LightProvider => ({
  id,
  async lightBlock(h) {
    const height = h === 'latest' ? BigInt(chain.blocks.length) : h;
    o.log?.push(height);
    o.onAsk?.(height);
    if (o.down === true) throw new Error(`${id} is down`);
    const lb = o.serve?.(height) ?? chain.blocks[Number(height) - 1];
    if (lb === undefined) throw new Error(`${id} has no block at height ${height}`);
    return strict(lb);
  },
});

const at = (chain: LightChain, h: bigint): LightBlock => chain.blocks[Number(h) - 1]!;
const rootAt = (chain: LightChain, h: bigint): TrustRoot => ({ height: h, headerHash: headerHash(at(chain, h).header), sources: ['a', 'b'] });

/** The block with a changed header and its commit relabelled to that header: consistent, but its signatures no longer verify. */
const forge = (lb: LightBlock, changes: Partial<Header>): LightBlock => {
  const header = { ...lb.header, ...changes };
  return { ...lb, header, commit: { ...lb.commit, blockId: headerHash(header) } };
};
const otherAppHash = new Uint8Array(48).fill(9);

type ClientOptions = Partial<LightClientOptions> & { clock?: { ms: bigint } };
/** A client of the chain: honest primary and one honest witness; the clock defaults to just after height 6. */
const client = (chain: LightChain, o: ClientOptions = {}): LightClient => {
  const { clock = { ms: lightTime(6n) + 1_000n }, ...rest } = o;
  return new LightClient({
    chainId: chain.chainId,
    backend,
    trustPeriodMs: TRUST_PERIOD,
    now: () => clock.ms,
    primary: provider('primary', chain),
    witnesses: [provider('witness-1', chain)],
    ...rest,
  });
};

/** assert.rejects validator: a LightClientError with this code (and a message matching `detail`). */
const code =
  (c: string, detail?: RegExp) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof LightClientError, `expected a LightClientError, got ${String(e)}`);
    assert.equal(e.code, c, e.message);
    if (detail !== undefined) assert.match(e.message, detail);
    return true;
  };

// Trust-root candidates: 32-byte filler hashes and a fixed "now".
const NOW = 1_900_000_000_000n;
const H = (n: number): Bytes => new Uint8Array(32).fill(n);
const cand = (source: string, height = 10n, headerHash = H(1), headerTimeMs = NOW - DAY_MS) => ({ source, height, headerHash, headerTimeMs });

// ---------------------------------------------------------------- AT-8: trust root

test('AT-8 no trust root means UNTRUSTED', async () => {
  assert.deepEqual(agreeTrustRoot([], NOW, TRUST_PERIOD), { ok: false, reason: 'not enough sources' });
  const chain = await buildLightChain();
  const log: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }) });
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
  await assert.rejects(c.verifyTo(1n), code('NO_TRUST_ROOT'));
  await assert.rejects(c.verifyTo('latest'), code('NO_TRUST_ROOT'));
  assert.deepEqual(log, []);
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
});

test('AT-8 one source is not enough', () => {
  const notEnough = { ok: false, reason: 'not enough sources' };
  assert.deepEqual(agreeTrustRoot([cand('a')], NOW, TRUST_PERIOD), notEnough);
  // A source counts once: only its first candidate is used, so its later ones neither help nor conflict.
  assert.deepEqual(agreeTrustRoot([cand('a'), cand('a'), cand('a', 10n, H(2))], NOW, TRUST_PERIOD), notEnough);
  assert.deepEqual(agreeTrustRoot([cand('b'), cand('a')], NOW, TRUST_PERIOD), {
    ok: true,
    root: { height: 10n, headerHash: H(1), sources: ['a', 'b'] },
  });
  assert.deepEqual(agreeTrustRoot([cand('a'), cand('b')], NOW, TRUST_PERIOD, 3), notEnough);
  assert.equal(agreeTrustRoot([cand('a')], NOW, TRUST_PERIOD, 1).ok, true);
  for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => agreeTrustRoot([cand('a'), cand('b')], NOW, TRUST_PERIOD, bad), RangeError);
});

test('AT-8 disagreeing sources are rejected', () => {
  const disagree = { ok: false, reason: 'sources disagree' };
  assert.deepEqual(agreeTrustRoot([cand('a'), cand('b', 10n, H(2))], NOW, TRUST_PERIOD), disagree);
  // A majority does not outvote a conflicting source.
  assert.deepEqual(agreeTrustRoot([cand('a'), cand('b'), cand('c'), cand('d', 10n, H(2))], NOW, TRUST_PERIOD), disagree);
  // The same hash with another header time is a disagreement too.
  assert.deepEqual(agreeTrustRoot([cand('a'), cand('b', 10n, H(1), NOW - DAY_MS + 1n)], NOW, TRUST_PERIOD), disagree);
  // Different heights do not conflict: the group with the most sources wins, a tie goes to the higher height.
  const most = agreeTrustRoot([cand('a', 10n), cand('b', 11n, H(2)), cand('c', 10n)], NOW, TRUST_PERIOD);
  assert.deepEqual(most, { ok: true, root: { height: 10n, headerHash: H(1), sources: ['a', 'c'] } });
  const tie = agreeTrustRoot([cand('a', 10n), cand('d', 11n, H(2)), cand('c', 10n), cand('b', 11n, H(2))], NOW, TRUST_PERIOD);
  assert.deepEqual(tie, { ok: true, root: { height: 11n, headerHash: H(2), sources: ['b', 'd'] } });
});

test('AT-8 trust root older than 14 days is rejected', async () => {
  const edge = NOW - TRUST_PERIOD;
  assert.equal(TRUST_PERIOD, 14n * DAY_MS);
  assert.equal(agreeTrustRoot([cand('a', 10n, H(1), edge), cand('b', 10n, H(1), edge)], NOW, TRUST_PERIOD).ok, true);
  assert.deepEqual(agreeTrustRoot([cand('a', 10n, H(1), edge - 1n), cand('b', 10n, H(1), edge - 1n)], NOW, TRUST_PERIOD), {
    ok: false,
    reason: 'too old',
  });
  // The light client refuses a root older than its trust period as well, and stays untrusted.
  const chain = await buildLightChain();
  const c = client(chain, { clock: { ms: lightTime(1n) + TRUST_PERIOD + 1n } });
  await assert.rejects(c.init(rootAt(chain, 1n)), code('EXPIRED'));
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
});

// ---------------------------------------------------------------- verification

test('sequential verification across a validator change', async () => {
  const chain = await buildLightChain();
  const log: bigint[] = [];
  const wlog: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }), witnesses: [provider('witness-1', chain, { log: wlog })] });
  await c.init(rootAt(chain, 1n));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
  // Height 2 announces S2 as its next set; height 3 is the first block of S2.
  assert.ok(!equal(at(chain, 2n).header.validatorsHash, at(chain, 3n).header.validatorsHash));
  assert.ok(equal(at(chain, 2n).header.nextValidatorsHash, at(chain, 3n).header.validatorsHash));
  for (let h = 2n; h <= 6n; h++) {
    const lb = await c.verifyTo(h);
    assert.ok(equal(headerHash(lb.header), headerHash(at(chain, h).header)));
    assert.deepEqual(c.status(), { state: 'TRUSTED', height: h });
  }
  assert.deepEqual(log, [1n, 2n, 3n, 4n, 5n, 6n]);
  // Every block that became trusted, the root included, was compared with the witness.
  assert.deepEqual(wlog, [1n, 2n, 3n, 4n, 5n, 6n]);
  // A verified height is served from the cache.
  await c.verifyTo(4n);
  assert.deepEqual(log, [1n, 2n, 3n, 4n, 5n, 6n]);
});

test('returned cached light blocks cannot mutate trusted headers, commits or validator sets', async () => {
  const chain = await buildLightChain();
  const c = client(chain);
  await c.init(rootAt(chain, 1n));
  const first = await c.verifyTo(6n);
  const expectedHeader = headerHash(at(chain, 6n).header);
  const expectedValidators = at(chain, 6n).validators.hash();
  first.header.appHash[0] ^= 0xff;
  first.commit.blockId[0] ^= 0xff;
  first.commit.signatures[0]!.validatorAddress[0] ^= 0xff;
  first.validators.validators[0]!.consKey[0] ^= 0xff;
  first.nextValidators.validators[0]!.address[0] ^= 0xff;

  const second = await c.verifyTo(6n);
  assert.ok(equal(headerHash(second.header), expectedHeader));
  assert.ok(equal(second.validators.hash(), expectedValidators));
  assert.equal(second.commit.blockId[0], at(chain, 6n).commit.blockId[0]);
  assert.equal(c.status().state, 'TRUSTED');
});

test('mutating a primary provider block after init cannot mutate the trust anchor', async () => {
  const chain = await buildLightChain();
  const supplied: LightBlock[] = [];
  const primary: LightProvider = {
    id: 'primary',
    async lightBlock(h) {
      const lb = strict(at(chain, h === 'latest' ? 1n : h));
      supplied.push(lb);
      return lb;
    },
  };
  const c = client(chain, { primary });
  await c.init(rootAt(chain, 1n));
  const original = supplied[0]!;
  original.header.appHash[0] ^= 0xff;
  original.commit.blockId[0] ^= 0xff;
  original.validators.validators[0]!.consKey[0] ^= 0xff;
  const verified = await c.verifyTo(2n);
  assert.ok(equal(headerHash(verified.header), headerHash(at(chain, 2n).header)));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 2n });
});

test('skipping verification with 1/3 overlap', async () => {
  const chain = await buildLightChain();
  // V1 and V2 of S1 (2 of 4 equal powers) signed height 3: at least 1/3 of the trusted set.
  const overlap = await verifyCommitTrusting(backend, chain.chainId, at(chain, 1n).nextValidators, at(chain, 3n).commit);
  assert.equal(overlap.signedPower * 2n, overlap.totalPower);
  const log: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }) });
  await c.init(rootAt(chain, 1n));
  const lb = await c.verifyTo(3n);
  assert.ok(equal(headerHash(lb.header), headerHash(at(chain, 3n).header)));
  assert.deepEqual(log, [1n, 3n]); // height 2 is skipped
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 3n });
  // The trust comes from the trusted block's next set: height 2's next set S2 holds V5 and V6, which signed
  // height 6, so 2 -> 6 needs no pivot (its own set S1 holds none of them).
  const log2: bigint[] = [];
  const c2 = client(chain, { primary: provider('primary', chain, { log: log2 }) });
  await c2.init(rootAt(chain, 2n));
  await c2.verifyTo(6n);
  assert.deepEqual(log2, [2n, 6n]);
  assert.deepEqual(c2.status(), { state: 'TRUSTED', height: 6n });
});

test('bisection: skipping 1 -> 6 verifies the pivot 3 first', async () => {
  const chain = await buildLightChain();
  // No signer of height 6 (V5, V6, V7) is in S1, so the direct skip lacks trust.
  const none = await verifyCommitTrusting(backend, chain.chainId, at(chain, 1n).nextValidators, at(chain, 6n).commit);
  assert.equal(none.signedPower, 0n);
  const log: bigint[] = [];
  const wlog: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }), witnesses: [provider('witness-1', chain, { log: wlog })] });
  await c.init(rootAt(chain, 1n));
  const lb = await c.verifyTo(6n);
  assert.ok(equal(headerHash(lb.header), headerHash(at(chain, 6n).header)));
  assert.deepEqual(log, [1n, 6n, 3n]); // target, then the pivot 1 + (6 - 1) / 2; 3 -> 6 reuses the target
  assert.deepEqual(wlog, [1n, 3n, 6n]); // the pivot was compared with the witness before 3 -> 6
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
  await c.verifyTo(3n); // the pivot is cached
  assert.deepEqual(log, [1n, 6n, 3n]);

  // The fetch budget covers bisection: one block is too few, two are enough.
  const tight = client(chain, { maxLightBlocks: 1 });
  await tight.init(rootAt(chain, 1n));
  await assert.rejects(tight.verifyTo(6n), code('TOO_MANY_BLOCKS'));
  assert.deepEqual(tight.status(), { state: 'TRUSTED', height: 1n });
  const enough = client(chain, { maxLightBlocks: 2 });
  await enough.init(rootAt(chain, 1n));
  await enough.verifyTo(6n);
  assert.deepEqual(enough.status(), { state: 'TRUSTED', height: 6n });
});

test("verifyTo('latest') resolves the height through the primary", async () => {
  const chain = await buildLightChain();
  const log: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }) });
  await c.init(rootAt(chain, 1n));
  const lb = await c.verifyTo('latest');
  assert.equal(lb.header.height, 6n);
  assert.deepEqual(log, [1n, 6n, 3n]); // the 'latest' answer is the target; only the pivot is fetched again
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
  await assert.rejects(c.verifyTo(0n), RangeError);
});

// ---------------------------------------------------------------- witnesses

test('conflicting header from witness halts', async () => {
  const chain = await buildLightChain();
  const evil = forge(at(chain, 3n), { appHash: otherAppHash });
  const liar = provider('liar', chain, { serve: (h) => (h === 3n ? evil : undefined) });
  const c = client(chain, { witnesses: [provider('honest', chain), liar] });
  await c.init(rootAt(chain, 1n));
  await c.verifyTo(2n);
  await assert.rejects(c.verifyTo(3n), code('CONFLICT', /liar/));
  assert.deepEqual(c.status(), { state: 'HALTED', reason: 'CONFLICT', height: 3n });
  // For good: cached heights, other heights and a fresh root are all refused.
  await assert.rejects(c.verifyTo(2n), code('HALTED'));
  await assert.rejects(c.verifyTo(4n), code('HALTED'));
  await assert.rejects(c.init(rootAt(chain, 1n)), code('HALTED'));
  assert.deepEqual(c.status(), { state: 'HALTED', reason: 'CONFLICT', height: 3n });

  // A conflict on the trust root halts init too.
  const liarAt1 = provider('liar', chain, { serve: (h) => (h === 1n ? forge(at(chain, 1n), { appHash: otherAppHash }) : undefined) });
  const c2 = client(chain, { witnesses: [liarAt1] });
  await assert.rejects(c2.init(rootAt(chain, 1n)), code('CONFLICT', /liar/));
  assert.deepEqual(c2.status(), { state: 'HALTED', reason: 'CONFLICT', height: 1n });
});

test('a witness that throws is ignored while another answers', async () => {
  const chain = await buildLightChain();
  // A down witness and one that answers with another height are ignored; the honest one confirms.
  const wrongHeight = provider('wrong-height', chain, { serve: () => at(chain, 2n) });
  const c = client(chain, { witnesses: [provider('down', chain, { down: true }), wrongHeight, provider('honest', chain)] });
  await c.init(rootAt(chain, 1n));
  await c.verifyTo(3n);
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 3n });

  // With no witness answering, nothing new becomes trusted.
  const w = { down: false };
  const c2 = client(chain, { witnesses: [provider('w1', chain, w), provider('w2', chain, w)] });
  await c2.init(rootAt(chain, 1n));
  w.down = true;
  await assert.rejects(c2.verifyTo(3n), code('NO_WITNESS_RESPONSE'));
  assert.deepEqual(c2.status(), { state: 'TRUSTED', height: 1n });
  const c3 = client(chain, { witnesses: [provider('w1', chain, { down: true })] });
  await assert.rejects(c3.init(rootAt(chain, 1n)), code('NO_WITNESS_RESPONSE'));
  assert.deepEqual(c3.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
});

test('trust initialization requires distinct source identities and an independent witness', async () => {
  const chain = await buildLightChain();
  const root = rootAt(chain, 1n);
  const c = client(chain);
  await assert.rejects(c.init({ ...root, sources: ['same', ' same '] }), code('NO_TRUST_ROOT'));
  assert.equal(c.status().state, 'UNTRUSTED');
  const primary = provider('primary', chain);
  const withoutWitness = client(chain, { primary, witnesses: [primary, provider('primary', chain)] });
  await assert.rejects(withoutWitness.init(root), code('NO_WITNESS'));
  await c.init(root);
  assert.equal(c.status().state, 'TRUSTED');
});

test('no witness means UNTRUSTED with NO_WITNESS', async () => {
  const chain = await buildLightChain();
  const log: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }), witnesses: [] });
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_WITNESS' });
  await assert.rejects(c.init(rootAt(chain, 1n)), code('NO_WITNESS'));
  await assert.rejects(c.verifyTo(2n), code('NO_WITNESS'));
  await assert.rejects(c.verifyTo('latest'), code('NO_WITNESS'));
  assert.deepEqual(log, []);
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_WITNESS' });
});

// ---------------------------------------------------------------- faults

test('light client rejects a substituted validator set', async () => {
  const chain = await buildLightChain();
  const s3 = at(chain, 5n).validators;
  const primaryServing = (lb: LightBlock) => provider('primary', chain, { serve: (h) => (h === 3n ? lb : undefined) });

  // Only the set is swapped: it no longer matches the header.
  const swapped = { ...at(chain, 3n), validators: s3 };
  const a = client(chain, { primary: primaryServing(swapped) });
  await a.init(rootAt(chain, 2n));
  await assert.rejects(a.verifyTo(3n), code('INVALID_LIGHT_BLOCK', /validators hash/));

  // The header names the substituted set as well (commit relabelled): it is not the set block 2 announced.
  const renamed = { ...forge(at(chain, 3n), { validatorsHash: s3.hash(), nextValidatorsHash: s3.hash() }), validators: s3, nextValidators: s3 };
  assert.equal(checkLightBlock(renamed, chain.chainId), null);
  const b = client(chain, { primary: primaryServing(renamed) });
  await b.init(rootAt(chain, 2n));
  await assert.rejects(b.verifyTo(3n), code('VALIDATORS_MISMATCH'));
  assert.deepEqual(b.status(), { state: 'TRUSTED', height: 2n });
  // Skipping from height 1 lacks trust, bisects through 2 and meets the same mismatch; the pivot is not kept.
  const c = client(chain, { primary: primaryServing(renamed) });
  await c.init(rootAt(chain, 1n));
  await assert.rejects(c.verifyTo(3n), code('VALIDATORS_MISMATCH'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
});

test('light client rejects a commit for a different header', async () => {
  const chain = await buildLightChain();
  const primaryServing = (lb: LightBlock) => provider('primary', chain, { serve: (h) => (h === 3n ? lb : undefined) });
  // The header changed under the original commit.
  const changed = { ...at(chain, 3n), header: { ...at(chain, 3n).header, appHash: otherAppHash } };
  const a = client(chain, { primary: primaryServing(changed) });
  await a.init(rootAt(chain, 2n));
  await assert.rejects(a.verifyTo(3n), code('INVALID_LIGHT_BLOCK', /commit block id/));
  // The commit of another height.
  const moved = { ...at(chain, 3n), commit: at(chain, 4n).commit };
  const b = client(chain, { primary: primaryServing(moved) });
  await b.init(rootAt(chain, 2n));
  await assert.rejects(b.verifyTo(3n), code('INVALID_LIGHT_BLOCK', /commit height/));
  // The commit relabelled to the changed header: its signatures are for the real one.
  const relabelled = forge(at(chain, 3n), { appHash: otherAppHash });
  const c = client(chain, { primary: primaryServing(relabelled) });
  await c.init(rootAt(chain, 2n));
  await assert.rejects(c.verifyTo(3n), code('COMMIT', /signature at index \d/));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 2n });
  const d = client(chain, { primary: primaryServing(relabelled) });
  await d.init(rootAt(chain, 1n));
  await assert.rejects(d.verifyTo(3n), code('COMMIT', /signature at index \d/));
  assert.deepEqual(d.status(), { state: 'TRUSTED', height: 1n });
});

test('header beyond the allowed clock drift is rejected', async () => {
  const chain = await buildLightChain();
  const clock = { ms: lightTime(2n) - DRIFT - 1n };
  const c = client(chain, { clock });
  await c.init(rootAt(chain, 1n));
  await assert.rejects(c.verifyTo(2n), code('CLOCK_DRIFT'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
  clock.ms += 1n; // header 2 is now exactly at the limit
  await c.verifyTo(2n);
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 2n });
  // A root header from the future is refused too; the drift is a constructor option.
  const c2 = client(chain, { clock: { ms: lightTime(1n) - 1n }, maxClockDriftMs: 0n });
  await assert.rejects(c2.init(rootAt(chain, 1n)), code('CLOCK_DRIFT'));
  assert.deepEqual(c2.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
});

test('a header not later than the trusted one is rejected', async () => {
  const chain = await buildLightChain();
  const early = forge(at(chain, 3n), { timeMs: lightTime(1n) });
  const c = client(chain, { primary: provider('primary', chain, { serve: (h) => (h === 3n ? early : undefined) }) });
  await c.init(rootAt(chain, 1n));
  await assert.rejects(c.verifyTo(3n), code('TIME'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
});

test('init checks the root, the commit and the provider', async () => {
  const chain = await buildLightChain();
  // The root names another header.
  await assert.rejects(client(chain).init({ ...rootAt(chain, 1n), headerHash: headerHash(at(chain, 2n).header) }), code('ROOT_MISMATCH'));
  // Agreeing sources are not enough: init verifies the commit itself.
  const fake = forge(at(chain, 1n), { appHash: otherAppHash });
  const lying = client(chain, { primary: provider('primary', chain, { serve: (h) => (h === 1n ? fake : undefined) }) });
  await assert.rejects(lying.init({ height: 1n, headerHash: headerHash(fake.header), sources: ['a', 'b'] }), code('COMMIT', /signature at index \d/));
  assert.deepEqual(lying.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
  // A block of another chain.
  await assert.rejects(client(chain, { chainId: new Uint8Array(48).fill(1) }).init(rootAt(chain, 1n)), code('INVALID_LIGHT_BLOCK', /chain id/));
  // The primary must answer, with the requested height.
  await assert.rejects(client(chain, { primary: provider('primary', chain, { down: true }) }).init(rootAt(chain, 1n)), code('PROVIDER', /primary/));
  await assert.rejects(client(chain, { primary: provider('primary', chain, { serve: () => at(chain, 2n) }) }).init(rootAt(chain, 1n)), code('PROVIDER'));
  const c = client(chain, { primary: provider('primary', chain, { serve: (h) => (h === 3n ? at(chain, 4n) : undefined) }) });
  await c.init(rootAt(chain, 1n));
  await assert.rejects(c.verifyTo(3n), code('PROVIDER'));
});

// ---------------------------------------------------------------- backward, expiry, backend failure

test('backward verification follows the hash chain', async () => {
  const chain = await buildLightChain();
  const log: bigint[] = [];
  const wlog: bigint[] = [];
  const c = client(chain, { primary: provider('primary', chain, { log }), witnesses: [provider('witness-1', chain, { log: wlog })] });
  await c.init(rootAt(chain, 1n));
  await c.verifyTo(6n); // verified heights: 1, 3 (pivot), 6
  log.length = 0;
  wlog.length = 0;
  // From the nearest verified height above: 3 for height 2, then 6 for height 4 (through 5).
  const b2 = await c.verifyTo(2n);
  assert.ok(equal(headerHash(b2.header), headerHash(at(chain, 2n).header)));
  assert.deepEqual(log, [2n]);
  const b4 = await c.verifyTo(4n);
  assert.ok(equal(headerHash(b4.header), headerHash(at(chain, 4n).header)));
  assert.deepEqual(log, [2n, 5n, 4n]);
  await c.verifyTo(5n); // cached on the way down
  assert.deepEqual(log, [2n, 5n, 4n]);
  assert.deepEqual(wlog, []); // no witness check, and the trusted height stays
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });

  // A consistent block that does not hash to the next header's lastBlockId breaks the chain.
  const broken = forge(at(chain, 4n), { appHash: otherAppHash });
  assert.equal(checkLightBlock(broken, chain.chainId), null);
  const log2: bigint[] = [];
  const c2 = client(chain, { primary: provider('primary', chain, { log: log2, serve: (h) => (h === 4n ? broken : undefined) }) });
  await c2.init(rootAt(chain, 6n));
  await assert.rejects(c2.verifyTo(4n), code('CHAIN_BROKEN'));
  await c2.verifyTo(5n); // nothing from the failed walk was kept: 5 is fetched again
  assert.deepEqual(log2, [6n, 5n, 4n, 5n]);
  assert.deepEqual(c2.status(), { state: 'TRUSTED', height: 6n });
});

test('a call that overlaps a new init rejects under the stale root and leaves the new root alone', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  // A primary whose 'latest' lags behind the trusted height and answers only when the test releases it.
  const primary: LightProvider = {
    id: 'primary',
    async lightBlock(h) {
      if (h !== 'latest') return strict(at(chain, h));
      await gate;
      return strict(at(chain, 4n));
    },
  };
  const c = client(chain, { primary });
  await c.init(rootAt(chain, 6n));
  const pending = c.verifyTo('latest');
  await c.init(rootAt(chain, 1n)); // lands while the call waits for 'latest'
  release();
  await assert.rejects(pending, code('STALE_TRUST'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
});

test('an init that overlaps another init rejects its stale root', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  let started = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (started = r));
  const primary: LightProvider = {
    id: 'primary',
    async lightBlock(h) {
      if (h === 1n) {
        started();
        await gate;
      }
      return strict(at(chain, h === 'latest' ? 6n : h));
    },
  };
  const c = client(chain, { primary });
  const oldRoot = c.init(rootAt(chain, 1n));
  await waiting;
  await c.init(rootAt(chain, 6n));
  release();
  await assert.rejects(oldRoot, code('STALE_TRUST'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
});

test('a witness conflict from a stale generation cannot halt a newly initialized root', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  let started = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (started = r));
  const staleConflict = provider('stale-conflict', chain, {
    serve: (h) => (h === 2n ? forge(at(chain, 2n), { appHash: otherAppHash }) : undefined),
  });
  const witness: LightProvider = {
    id: staleConflict.id,
    async lightBlock(h) {
      if (h === 2n) {
        started();
        await gate;
      }
      return staleConflict.lightBlock(h);
    },
  };
  const c = client(chain, { witnesses: [witness] });
  await c.init(rootAt(chain, 1n));
  const oldRun = c.verifyTo(2n);
  await waiting;
  await c.init(rootAt(chain, 6n));
  release();
  await assert.rejects(oldRun, code('STALE_TRUST'));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
});

test('a cached latest result is rejected if its trust anchor expires while the provider is pending', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const clock = { ms: lightTime(1n) + 1n };
  const primary: LightProvider = {
    id: 'primary',
    async lightBlock(h) {
      if (h === 'latest') await gate;
      return strict(at(chain, h === 'latest' ? 1n : h));
    },
  };
  const c = client(chain, { clock, primary });
  await c.init(rootAt(chain, 1n));
  const pending = c.verifyTo('latest');
  clock.ms = lightTime(1n) + TRUST_PERIOD + 1n;
  release();
  await assert.rejects(pending, code('EXPIRED'));
  assert.deepEqual(c.status(), { state: 'EXPIRED', height: 1n });
});

test('an in-flight forward verification does not advance trusted height after its anchor expires', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  let started = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (started = r));
  const clock = { ms: lightTime(1n) + 1n };
  const witness: LightProvider = {
    id: 'witness',
    async lightBlock(h) {
      if (h === 2n) {
        started();
        await gate;
      }
      return strict(at(chain, h === 'latest' ? 1n : h));
    },
  };
  const c = client(chain, { clock, witnesses: [witness] });
  await c.init(rootAt(chain, 1n));
  const pending = c.verifyTo(2n);
  await waiting;
  clock.ms = lightTime(1n) + TRUST_PERIOD + 1n;
  release();
  await assert.rejects(pending, code('EXPIRED'));
  assert.deepEqual(c.status(), { state: 'EXPIRED', height: 1n });
});

test('a cached latest result is rejected if another verification halts the client while it is pending', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const primary: LightProvider = {
    id: 'primary',
    async lightBlock(h) {
      if (h === 'latest') await gate;
      return strict(at(chain, h === 'latest' ? 2n : h));
    },
  };
  const liar = provider('liar', chain, { serve: (h) => (h === 3n ? forge(at(chain, 3n), { appHash: otherAppHash }) : undefined) });
  const c = client(chain, { primary, witnesses: [provider('honest', chain), liar] });
  await c.init(rootAt(chain, 1n));
  await c.verifyTo(2n);
  const pending = c.verifyTo('latest');
  await assert.rejects(c.verifyTo(3n), code('CONFLICT', /liar/));
  release();
  await assert.rejects(pending, code('HALTED'));
  assert.deepEqual(c.status(), { state: 'HALTED', reason: 'CONFLICT', height: 3n });
});

test('an init whose root expires while witnesses are pending does not install it', async () => {
  const chain = await buildLightChain();
  let release = (): void => {};
  let started = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (started = r));
  const clock = { ms: lightTime(1n) + 1n };
  const witness: LightProvider = {
    id: 'witness',
    async lightBlock(h) {
      started();
      await gate;
      return strict(at(chain, h === 'latest' ? 1n : h));
    },
  };
  const c = client(chain, { clock, witnesses: [witness] });
  const pending = c.init(rootAt(chain, 1n));
  await waiting;
  clock.ms = lightTime(1n) + TRUST_PERIOD + 1n;
  release();
  await assert.rejects(pending, code('EXPIRED'));
  assert.deepEqual(c.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
});

test('trust expires after the trust period', async () => {
  const chain = await buildLightChain();
  const clock = { ms: lightTime(1n) };
  const c = client(chain, { clock });
  await c.init(rootAt(chain, 1n));
  clock.ms = lightTime(1n) + TRUST_PERIOD;
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
  clock.ms += 1n;
  assert.deepEqual(c.status(), { state: 'EXPIRED', height: 1n });
  await assert.rejects(c.verifyTo(2n), code('EXPIRED'));
  await assert.rejects(c.verifyTo(1n), code('EXPIRED'));
  // A fresh root is the way out.
  await c.init(rootAt(chain, 6n));
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
});

test('a backend failure propagates out of verifyTo and leaves the client unchanged', async () => {
  const chain = await buildLightChain();
  const sw = { broken: false };
  const flaky = createOpensslBackend({
    verifyImpl: ((...args: unknown[]) => {
      if (sw.broken) throw new Error('boom');
      return (cryptoVerify as (...a: unknown[]) => unknown)(...args);
    }) as unknown as typeof cryptoVerify,
  });
  const isBackendError = (e: unknown): boolean => e instanceof CryptoBackendError;

  // During init: no root is taken.
  sw.broken = true;
  const a = client(chain, { backend: flaky });
  await assert.rejects(a.init(rootAt(chain, 1n)), isBackendError);
  assert.deepEqual(a.status(), { state: 'UNTRUSTED', reason: 'NO_TRUST_ROOT' });
  sw.broken = false;

  // Once the bisection pivot 3 has been verified (the witness is asked about it), the backend breaks
  // before 3 -> 6: the error propagates unwrapped and the verified pivot is not kept.
  let armed = true;
  const log: bigint[] = [];
  const onAsk = (h: bigint): void => {
    if (armed && h === 3n) {
      armed = false;
      sw.broken = true;
    }
  };
  const c = client(chain, { backend: flaky, primary: provider('primary', chain, { log }), witnesses: [provider('witness-1', chain, { onAsk })] });
  await c.init(rootAt(chain, 1n));
  await assert.rejects(c.verifyTo(6n), isBackendError);
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
  await assert.rejects(c.verifyTo(2n), isBackendError);
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 1n });
  sw.broken = false;
  await c.verifyTo(6n);
  assert.deepEqual(log, [1n, 6n, 3n, 2n, 6n, 3n]); // the pivot was fetched again
  assert.deepEqual(c.status(), { state: 'TRUSTED', height: 6n });
});

// ---------------------------------------------------------------- the test chain itself

test('the light chain is a signed hash chain whose headers carry the state root', async () => {
  const chain = await buildLightChain();
  assert.equal(chain.blocks.length, 6);
  const root = appHashOf(await lightChainState(chain.chainId));
  assert.ok(equal(root, appHashOf(chain.state)));
  chain.blocks.forEach((lb, i) => {
    assert.equal(lb.header.height, BigInt(i + 1));
    assert.equal(checkLightBlock(lb, chain.chainId), null);
    assert.ok(equal(lb.header.appHash, root));
    assert.ok(equal(lb.header.lastBlockId, i === 0 ? new Uint8Array(32) : headerHash(chain.blocks[i - 1]!.header)));
    if (i > 0) assert.ok(lb.header.timeMs > chain.blocks[i - 1]!.header.timeMs);
    const flags = lb.commit.signatures.map((s) => s.flag);
    assert.equal(flags.filter((f) => f === BLOCK_ID_FLAG.COMMIT).length, 3);
    assert.equal(flags.filter((f) => f === BLOCK_ID_FLAG.ABSENT).length, 1);
  });
  assert.ok(equal(at(chain, 6n).header.nextValidatorsHash, at(chain, 6n).header.validatorsHash));

  // Both accounts prove against every header's appHash.
  const revealedId = accountIdOf(chain.chainId, policyOf(chain.revealed));
  const unrevealedId = accountIdOf(chain.chainId, policyOf(chain.unrevealed));
  const revealed = chain.state.account(revealedId)!;
  const unrevealed = chain.state.account(unrevealedId)!;
  assert.deepEqual(revealed.policy, policyOf(chain.revealed));
  assert.equal(revealed.balance, 1_000_000n);
  assert.equal(revealed.sequence, 3n);
  assert.equal(unrevealed.policy, null);
  assert.equal(unrevealed.balance, 500n);
  assert.equal(unrevealed.sequence, 0n);
  for (const lb of chain.blocks) {
    for (const id of [revealedId, unrevealedId]) {
      assert.deepEqual(verifyAccountProof(lb.header.appHash, id, accountProof(chain.state, id)!), chain.state.account(id));
    }
  }
});
