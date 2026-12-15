// The format 3 parser refuses every malformed field, even when its checksums are recomputed to match.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { BLOCK_ID_FLAG, CONS_SIG_BYTES, ValidatorSet, consKeyOf, encodeBlock, encodeCommit, validatorAddress } from '@qubitcent/core';
import type { Block, Bytes, Commit } from '@qubitcent/core';
import {
  decodeMembership, decodeRecord, encodeMembership, encodeRecord, metaPrefixLength, readMeta, setOf, sha256Hex, splitRecord,
} from '../src/store/record-v3.ts';
import type { Membership, RecordContent } from '../src/store/record-v3.ts';
import { getAppFixture } from './app-fixture.ts';

const fixture = await getAppFixture();
const filled = (n: number, b: number): Bytes => new Uint8Array(n).fill(b);
const vals = new ValidatorSet(fixture.core.cons.slice(0, 3).map((k, i) => {
  const consKey = consKeyOf(k);
  return { address: validatorAddress(consKey), consKey, power: BigInt(10 + i), priority: BigInt(i) };
}));
const commitAt = (h: bigint): Commit => ({
  height: h, round: 0, blockId: filled(32, 1),
  signatures: vals.validators.map((v, i) => ({ flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: v.address, timestampMs: 5n, signature: filled(CONS_SIG_BYTES, i) })),
});
const blockAt = (h: bigint, lastCommit: Commit | null): Block => ({
  header: {
    chainId: filled(48, 1), height: h, timeMs: 1000n * h, lastBlockId: filled(32, 2), lastCommitHash: filled(32, 3), dataHash: filled(32, 4),
    validatorsHash: filled(32, 5), nextValidatorsHash: filled(32, 6), appHash: filled(48, 7), lastResultsHash: filled(32, 8),
    evidenceHash: filled(32, 9), proposerAddress: filled(20, 10),
  },
  txs: [filled(8, 3)], evidence: [], lastCommit,
});
const content = (h: bigint, lastCommit: Commit | null): RecordContent => ({
  block: blockAt(h, lastCommit), commit: commitAt(h), validators: vals, nextValidators: vals,
  results: [{ txId: filled(48, 4), code: 'OK', fee: 3n, weight: 2n }],
  validatorUpdates: [{ consKey: vals.validators[0]!.consKey, power: 0n }],
  events: [{ kind: 'TRANSFER', data: { amount: '1' } }],
});

const previous = encodeCommit(commitAt(1n));
const record2 = encodeRecord(content(2n, commitAt(1n)), previous);
const membershipOf = (sets: Map<string, Uint8Array>) => async (hash: string): Promise<Membership> => decodeMembership(sets.get(hash)!, hash);
const decode = (bytes: Uint8Array, h = 2n, prev: Uint8Array = previous) => decodeRecord(bytes, h, async () => prev, membershipOf(record2.sets));

/** Splits a record so a test can change one part and recompute both checksums. */
function parts(bytes: Uint8Array) {
  const b = Buffer.from(bytes);
  const metaLength = b.readUInt32BE(4);
  return { meta: JSON.parse(b.subarray(8, 8 + metaLength).toString('utf8')) as Record<string, unknown>, rest: b.subarray(8 + metaLength + 4, b.length - 4) };
}
function build(meta: unknown, rest: Uint8Array, metaText = JSON.stringify(meta)): Uint8Array {
  const m = Buffer.from(metaText, 'utf8');
  const u32 = (n: number) => { const x = Buffer.alloc(4); x.writeUInt32BE(n >>> 0, 0); return x; };
  const body = Buffer.concat([Buffer.from('QCB3'), u32(m.length), m, u32(crc32(m)), Buffer.from(rest)]);
  return Buffer.concat([body, u32(crc32(body))]);
}
const withMeta = (change: (meta: Record<string, unknown>) => void): Uint8Array => {
  const { meta, rest } = parts(record2.bytes);
  change(meta);
  return build(meta, rest);
};

test('format 3 parser: a valid record round-trips and refers to the previous commit', async () => {
  const { content: c, meta } = await decode(record2.bytes);
  assert.equal(meta.lastCommit, 'previous');
  assert.equal(meta.lastCommitSha256, sha256Hex(previous));
  assert.deepEqual(encodeBlock(c.block), encodeBlock(content(2n, commitAt(1n)).block));
  const inline = encodeRecord(content(2n, commitAt(1n)), null);
  assert.equal((await decodeRecord(inline.bytes, 2n, async () => assert.fail('not needed'), membershipOf(inline.sets))).meta.lastCommit, 'inline');
  // A previous commit that differs from the block's own is kept in full.
  const differing = encodeRecord(content(2n, commitAt(1n)), encodeCommit({ ...commitAt(1n), round: 1 }));
  assert.equal(readMeta(differing.bytes, 2n).meta.lastCommit, 'inline');
  assert.equal(metaPrefixLength(record2.bytes), readMeta(record2.bytes, 2n).end);
});

test('format 3 parser: every malformed meta field is refused under valid checksums', async () => {
  const cases: [string, (m: Record<string, unknown>) => void, RegExp][] = [
    ['format', (m) => { m.format = 2; }, /wrong fields or format/],
    ['extra field', (m) => { m.extra = 1; }, /wrong fields or format/],
    ['height', (m) => { m.height = '3'; }, /height mismatch/],
    ['height not decimal', (m) => { m.height = '02'; }, /not a decimal/],
    ['time', (m) => { m.timeMs = '-1'; }, /not a decimal/],
    ['block fields', (m) => { (m.block as Record<string, unknown>).extra = 1; }, /meta.block: wrong fields/],
    ['block sha', (m) => { (m.block as Record<string, unknown>).sha256 = 'AB'; }, /not a SHA-256/],
    ['lastCommit kind', (m) => { (m.block as Record<string, unknown>).lastCommit = 'elsewhere'; }, /unknown/],
    ['lastCommit hash missing', (m) => { (m.block as Record<string, unknown>).lastCommitSha256 = null; }, /lastCommitSha256/],
    ['inline with hash', (m) => { Object.assign(m.block as object, { lastCommit: 'inline' }); }, /must be null/],
    ['block length', (m) => { (m.block as Record<string, unknown>).bytes = 0; }, /positive length/],
    ['commit length', (m) => { m.commitBytes = 1.5; }, /positive length/],
    ['lists', (m) => { m.results = {}; }, /lists expected/],
    ['result fields', (m) => { (m.results as unknown[])[0] = { code: 'OK' }; }, /wrong fields/],
    ['result code', (m) => { ((m.results as Record<string, unknown>[])[0]!).code = 'E_NEW'; }, /unknown code/],
    ['result txId', (m) => { ((m.results as Record<string, unknown>[])[0]!).txId = 'AA'; }, /lowercase hex/],
    ['result fee', (m) => { ((m.results as Record<string, unknown>[])[0]!).fee = String(2n ** 128n); }, /out of range/],
    ['update fields', (m) => { (m.validatorUpdates as unknown[])[0] = { power: '1' }; }, /wrong fields/],
    ['event shape', (m) => { (m.events as unknown[])[0] = { kind: 'TRANSFER' }; }, /wrong shape/],
    ['event data', (m) => { (m.events as Record<string, Record<string, unknown>>[])[0]!.data!.amount = 1; }, /not a string/],
    ['set fields', (m) => { m.validators = { set: 'aa' }; }, /wrong fields/],
    ['set hash', (m) => { (m.validators as Record<string, unknown>).set = 'x'.repeat(64); }, /not a SHA-256/],
    ['priorities', (m) => { (m.validators as Record<string, unknown>).priorities = []; }, /expected a list/],
    ['priority', (m) => { (m.validators as Record<string, unknown[]>).priorities![0] = '-0'; }, /signed decimal/],
  ];
  for (const [name, change, pattern] of cases) await assert.rejects(decode(withMeta(change)), pattern, name);
  const { rest } = parts(record2.bytes);
  await assert.rejects(decode(build(null, rest, '{')), /meta:/, 'invalid JSON');
  await assert.rejects(decode(withMeta((m) => { (m.validators as Record<string, unknown[]>).priorities!.pop(); })), /priority count/);
});

test('format 3 parser: framing, lengths and the rebuilt block are checked', async () => {
  const b = Buffer.from(record2.bytes);
  await assert.rejects(decode(b.subarray(0, 10)), /checksum/);
  const wrongMagic = Buffer.from(b);
  wrongMagic.write('QCB2', 0, 'ascii');
  assert.throws(() => readMeta(wrongMagic, 2n), /not a format 3 record/);
  assert.throws(() => metaPrefixLength(wrongMagic), /not a format 3 record/);
  const zero = Buffer.from(b);
  zero.writeUInt32BE(0, 4);
  assert.throws(() => readMeta(zero, 2n), /meta length/);
  assert.throws(() => metaPrefixLength(zero), /meta length/);
  assert.throws(() => readMeta(b.subarray(0, 20), 2n), /truncated meta/);
  const badMetaCrc = Buffer.from(b);
  badMetaCrc[9]! ^= 1;
  assert.throws(() => readMeta(badMetaCrc, 2n), /meta checksum|meta:/);

  const { meta, rest } = parts(record2.bytes);
  const r = Buffer.from(rest);
  await assert.rejects(decode(build(meta, Buffer.concat([r, Buffer.from([0])]))), /truncated record|trailing/);
  await assert.rejects(decode(build(meta, r.subarray(0, r.length - 3))), /truncated record/);
  await assert.rejects(decode(build({ ...meta, commitBytes: Number(meta.commitBytes) + 1 }, r)), /commit length differs/);
  await assert.rejects(decode(build({ ...meta, timeMs: '1' }, r)), /height or time mismatch/);
  await assert.rejects(decode(build({ ...meta, block: { ...(meta.block as object), sha256: '0'.repeat(64) } }, r)), /rebuilt block differs/);
  await assert.rejects(decode(record2.bytes, 2n, encodeCommit({ ...commitAt(1n), round: 9 })), /previous commit differs/);
  // A record that refers to the previous commit must not carry one itself.
  const inline = encodeRecord(content(2n, commitAt(1n)), null);
  const p = parts(inline.bytes);
  const refers = build({ ...p.meta, block: { ...(p.meta.block as object), lastCommit: 'previous', lastCommitSha256: sha256Hex(previous) } }, p.rest);
  await assert.rejects(decodeRecord(refers, 2n, async () => previous, membershipOf(inline.sets)), /also carries one/);
  assert.deepEqual(splitRecord(record2.bytes, 2n).commit, encodeCommit(commitAt(2n)));
});

test('format 3 parser: validator set files are checked for hash, framing and order', () => {
  const bytes = encodeMembership(vals);
  const hash = sha256Hex(bytes);
  const members = decodeMembership(bytes, hash);
  assert.deepEqual(setOf(members, vals.validators.map((v) => v.priority)).toJSON(), vals.toJSON());
  assert.throws(() => decodeMembership(bytes, '0'.repeat(64)), /does not match its hash/);
  const magic = Buffer.from(bytes);
  magic.write('QCS0', 0, 'ascii');
  assert.throws(() => decodeMembership(magic, sha256Hex(magic)), /not a validator set file/);
  const short = Buffer.from(bytes).subarray(0, bytes.length - 1);
  assert.throws(() => decodeMembership(short, sha256Hex(short)), /wrong length/);
  assert.throws(() => setOf([...members].reverse(), [0n, 1n, 2n]), /canonical order/);
  assert.throws(() => setOf(members, [0n]), /priority count/);
});
