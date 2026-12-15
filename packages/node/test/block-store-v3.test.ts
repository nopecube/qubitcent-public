// Format 3 block records: deduplicated previous commits and validator sets, checksums, the meta-only
// read path, and pruning that keeps every remaining record readable.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BLOCK_ID_FLAG, CONS_SIG_BYTES, ValidatorSet, consKeyOf, encodeBlock, encodeCommit, hex, validatorAddress } from '@qubitcent/core';
import type { Block, Bytes, Commit } from '@qubitcent/core';
import { BlockStore, StoreError } from '../src/index.ts';
import type { StoredBlock } from '../src/index.ts';
import { getAppFixture } from './app-fixture.ts';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), 'qc-v3-'));
  dirs.push(d);
  return d;
};
const filled = (n: number, b: number): Bytes => new Uint8Array(n).fill(b);
const corrupt = (pattern?: RegExp) => (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT' && (pattern === undefined || pattern.test(e.message));

const fixture = await getAppFixture();
/** A set of the first n fixture keys; `shift` changes powers so the membership differs. */
const setOf = (n: number, shift = 0, priority = 0n): ValidatorSet => new ValidatorSet(fixture.core.cons.slice(0, n).map((k, i) => {
  const consKey = consKeyOf(k);
  return { address: validatorAddress(consKey), consKey, power: BigInt(10 + i + shift), priority: priority + BigInt(i) };
}));

const commitAt = (h: bigint, vals: ValidatorSet, mark = 0): Commit => ({
  height: h, round: 0, blockId: filled(32, Number(h % 200n)),
  signatures: vals.validators.map((v, i) => ({
    flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: v.address, timestampMs: 1_700_000_000_000n + h, signature: filled(CONS_SIG_BYTES, (i + mark) % 256),
  })),
});

const blockAt = (h: bigint, lastCommit: Commit | null): Block => ({
  header: {
    chainId: filled(48, 1), height: h, timeMs: 1_700_000_000_000n + 1000n * h, lastBlockId: filled(32, 2), lastCommitHash: filled(32, 3),
    dataHash: filled(32, 4), validatorsHash: filled(32, 5), nextValidatorsHash: filled(32, 6), appHash: filled(48, 7),
    lastResultsHash: filled(32, 8), evidenceHash: filled(32, 9), proposerAddress: filled(20, 10),
  },
  txs: [filled(40, Number(h % 250n))], evidence: [], lastCommit,
});

/** A chain of stored heights from..to; each block carries the previous height's stored commit. */
function chain(from: bigint, to: bigint, vals: (h: bigint) => ValidatorSet = () => setOf(4)): StoredBlock[] {
  const out: StoredBlock[] = [];
  let previous: Commit | null = null;
  for (let h = from; h <= to; h++) {
    const v = vals(h);
    const commit = commitAt(h, v);
    out.push({
      block: blockAt(h, previous), commit, validators: v, nextValidators: vals(h + 1n),
      results: [{ txId: filled(48, Number(h % 250n)), code: 'OK', fee: 10n * h, weight: h }],
      validatorUpdates: [], events: [{ kind: 'TRANSFER', data: { height: h.toString() } }],
    });
    previous = commit;
  }
  return out;
}

const plain = (s: StoredBlock) => ({
  block: hex(encodeBlock(s.block)), commit: hex(encodeCommit(s.commit)),
  validators: s.validators.toJSON(), nextValidators: s.nextValidators.toJSON(),
  results: s.results, validatorUpdates: s.validatorUpdates, events: s.events,
});

test('opening a missing store or reading a legacy archive creates no directories', async () => {
  const dir = join(await tmp(), 'history');
  assert.equal(new BlockStore(dir).height(), 0n);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
  await mkdir(dir);
  const [s] = chain(1n, 1n);
  const legacy = { ...plain(s!), results: [], validatorUpdates: [] };
  await writeFile(join(dir, 'block-1.json'), JSON.stringify(legacy));
  assert.deepEqual(plain((await new BlockStore(dir).load(1n))!), legacy);
  assert.deepEqual(await readdir(dir), ['block-1.json']);
});

test('format 3: metadata-only startup restores exact compact replay byte counts', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  for (const s of chain(1n, 5n)) await store.save(s);
  const reopened = new BlockStore(dir);
  for (let h = 1n; h <= 5n; h++) {
    assert.equal(reopened.snapshotReplayBytes(h), null);
    assert.ok(await reopened.loadMeta(h));
    const expected = store.snapshotReplayBytes(h);
    assert.ok(expected !== null);
    assert.equal(reopened.snapshotReplayBytes(h), expected);
  }
});

test('format 3: a previous commit is stored once and checked when the next height is read', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  const blocks = chain(1n, 3n);
  for (const s of blocks) await store.save(s);
  const reopened = new BlockStore(dir);
  for (const s of blocks) assert.deepEqual(plain((await reopened.load(s.block.header.height))!), plain(s));
  const commitSize = encodeCommit(blocks[0]!.commit).length;
  const [r1, r2] = await Promise.all([1, 2].map((h) => readFile(join(dir, `block-${h}.qcb`))));
  assert.ok(r2!.length < r1!.length + commitSize / 2, 'record 2 does not repeat commit 1');

  // Record 1 replaced by one with a different commit: record 2 no longer matches what it refers to.
  const otherDir = join(await tmp(), 'b');
  await new BlockStore(otherDir).save({ ...blocks[0]!, commit: commitAt(1n, blocks[0]!.validators, 7) });
  await writeFile(join(dir, 'block-1.qcb'), await readFile(join(otherDir, 'block-1.qcb')));
  await assert.rejects(new BlockStore(dir).load(2n), corrupt(/previous commit differs/));
  assert.deepEqual(plain((await new BlockStore(dir).load(3n))!), plain(blocks[2]!), 'other heights are unaffected');
});

test('format 3: validator sets are stored once per membership and checked against their hash', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  // Priorities change every height; membership (keys and powers) does not.
  const blocks = chain(1n, 6n, (h) => setOf(4, 0, h));
  for (const s of blocks) await store.save(s);
  assert.equal((await readdir(join(dir, 'sets'))).length, 1, 'one file for six heights of the same membership');
  for (const s of blocks) assert.deepEqual(plain((await new BlockStore(dir).load(s.block.header.height))!), plain(s));
  const [file] = await readdir(join(dir, 'sets'));
  const path = join(dir, 'sets', file!);
  const original = await readFile(path);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 1]! ^= 1;
  await writeFile(path, tampered);
  await assert.rejects(new BlockStore(dir).load(3n), corrupt(/does not match its hash/));
  await rm(path);
  await assert.rejects(new BlockStore(dir).load(3n), corrupt());
  await writeFile(path, original);
});

test('format 3: pruning keeps the new lowest record self-contained and removes unused set files', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  // Heights 1-4 use membership A, 5-8 membership B (one more validator).
  const blocks = chain(1n, 8n, (h) => (h <= 4n ? setOf(3) : setOf(4)));
  for (const s of blocks) await store.save(s);
  assert.equal((await readdir(join(dir, 'sets'))).length, 2);
  assert.equal(await store.prune(5n), 4);
  assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.qcb')).sort(), ['block-5.qcb', 'block-6.qcb', 'block-7.qcb', 'block-8.qcb']);
  assert.equal((await readdir(join(dir, 'sets'))).length, 1, 'membership A is no longer used');
  const reopened = new BlockStore(dir);
  assert.equal(reopened.base(), 5n);
  for (const s of blocks.slice(4)) assert.deepEqual(plain((await reopened.load(s.block.header.height))!), plain(s));
  assert.equal(await reopened.load(4n), null);
});

test('format 3: a partial prune survives restart and retries the failed deletion', async () => {
  for (const restart of [false, true]) {
    const dir = await tmp();
    const blocks = chain(1n, 7n);
    const store = new BlockStore(dir);
    for (const s of blocks) await store.save(s);
    // A directory cannot be unlinked as a file, even when the tests run as root.
    const path = join(dir, 'block-2.qcb');
    const original = await readFile(path);
    await rm(path);
    await mkdir(path);
    await assert.rejects(store.prune(5n));
    await assert.rejects(readFile(join(dir, 'block-1.qcb')), { code: 'ENOENT' });
    await rm(path, { recursive: true });
    await writeFile(path, original);
    const files = (await readdir(dir)).sort();
    const recovered = restart ? new BlockStore(dir) : store;
    assert.deepEqual((await readdir(dir)).sort(), files, 'open never deletes files');
    assert.equal(recovered.base(), 5n);
    assert.equal(await recovered.load(4n), null);
    assert.deepEqual(plain((await recovered.load(5n))!), plain(blocks[4]!));
    await recovered.prune(5n);
    assert.deepEqual((await readdir(dir)).sort(), ['block-5.qcb', 'block-6.qcb', 'block-7.qcb', 'sets']);
    assert.equal(new BlockStore(dir).base(), 5n);
  }
});

test('format 3: an invalid prune marker cannot truncate history', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  for (const s of chain(1n, 4n)) await store.save(s);
  const marker = join(dir, 'prune.pending');
  const bytes = await readFile(join(dir, 'block-1.qcb'));
  for (const invalid of ['incomplete', 'QCP1 1 4 ' + '0'.repeat(64)]) {
    await writeFile(marker, invalid);
    assert.throws(() => new BlockStore(dir), corrupt(/prune/));
    assert.deepEqual(await readFile(join(dir, 'block-1.qcb')), bytes);
  }
  await rm(marker);
  assert.equal(new BlockStore(dir).base(), 1n);
});

test('format 3: unused set files are found from tracked use, without reading the remaining records', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  const blocks = chain(1n, 8n, (h) => (h <= 4n ? setOf(3) : setOf(4)));
  for (const s of blocks) await store.save(s);
  // A damaged record above the new base: the cleanup must not need to read it.
  const path = join(dir, 'block-8.qcb');
  const good = await readFile(path);
  const damaged = Buffer.from(good);
  damaged[20]! ^= 1;
  await writeFile(path, damaged);
  assert.equal(await store.prune(5n), 4);
  assert.equal((await readdir(join(dir, 'sets'))).length, 1, 'membership A is removed');
  await writeFile(path, good);
});

test('format 3: after a restart, set files wait until every remaining height was read; leftovers go too', async () => {
  const dir = await tmp();
  const blocks = chain(1n, 8n, (h) => (h <= 4n ? setOf(3) : setOf(4)));
  const first = new BlockStore(dir);
  for (const s of blocks) await first.save(s);
  // As if the process stopped after writing a set file but before its record.
  await writeFile(join(dir, 'sets', `${'f'.repeat(64)}.bin`), 'left over');
  const reopened = new BlockStore(dir);
  assert.equal(await reopened.prune(3n), 2);
  assert.equal((await readdir(join(dir, 'sets'))).length, 3, 'heights 3-8 were not read: no set is judged unused');
  for (let h = reopened.base(); h <= reopened.height(); h++) assert.ok(await reopened.loadMeta(h));
  assert.equal(await reopened.prune(5n), 2);
  assert.equal((await readdir(join(dir, 'sets'))).length, 1, 'membership A and the leftover file are removed');
  for (const s of blocks.slice(4)) assert.deepEqual(plain((await new BlockStore(dir).load(s.block.header.height))!), plain(s));
});

test('format 3: meta can be read without the block, under its own checksum', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  const [s] = chain(1n, 1n);
  await store.save(s!);
  const path = join(dir, 'block-1.qcb');
  const good = await readFile(path);
  const meta = await store.loadMeta(1n);
  assert.deepEqual(meta, { timeMs: s!.block.header.timeMs, results: s!.results, events: s!.events });
  // Damage in the block part fails a full load but not the meta read.
  const block = Buffer.from(good);
  block[block.length - 200]! ^= 1;
  await writeFile(path, block);
  await assert.rejects(store.load(1n), corrupt(/checksum/));
  assert.deepEqual(await store.loadMeta(1n), meta);
  // Damage in the meta fails both.
  const head = Buffer.from(good);
  head[20]! ^= 1;
  await writeFile(path, head);
  await assert.rejects(store.loadMeta(1n), corrupt());
  await assert.rejects(store.load(1n), corrupt());
  await writeFile(path, good);
});

test('format 3: reads that overlap a prune never fail', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  // A different membership at every height, so each prune also removes set files.
  const blocks = chain(1n, 40n, (h) => setOf(4, Number(h)));
  for (const s of blocks) await store.save(s);
  for (let retain = 2n; retain <= 39n; retain++) {
    const [loaded, meta] = await Promise.all([store.load(retain), store.loadMeta(retain), store.load(retain - 1n), store.prune(retain)]);
    assert.ok(loaded !== null && meta !== null, `height ${retain} stays readable while the height below is pruned`);
    assert.deepEqual(plain(loaded), plain(blocks[Number(retain) - 1]!));
  }
  assert.equal(store.base(), 39n);
});

test('format 3: a record is smaller than half of the format 2 file for the same height', async () => {
  const dir = await tmp();
  const store = new BlockStore(dir);
  const blocks = chain(1n, 2n, () => setOf(fixture.core.cons.length));
  for (const s of blocks) await store.save(s);
  const record = (await readFile(join(dir, 'block-2.qcb'))).length;
  const v2 = Buffer.byteLength(JSON.stringify({
    version: 2,
    blockBase64: Buffer.from(encodeBlock(blocks[1]!.block)).toString('base64'),
    commitBase64: Buffer.from(encodeCommit(blocks[1]!.commit)).toString('base64'),
    validators: blocks[1]!.validators.toJSON(), nextValidators: blocks[1]!.nextValidators.toJSON(),
  }));
  console.log(`format 3 record ${record} bytes, format 2 ${v2} bytes (${(100 * record / v2).toFixed(1)}%)`);
  assert.ok(record < v2 / 2);
});
