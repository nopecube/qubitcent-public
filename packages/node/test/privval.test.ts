import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { consVerify, CTX, equal, fromHex, hex, QC_SUITE_1, suiteKeygen, voteSignBytes } from '@qubitcent/core';
import type { Bytes, SuiteKeys, Vote } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { FilePrivVal, PrivValError } from '../src/index.ts';

const backend = createOpensslBackend();
const chainId: Bytes = new Uint8Array(48).fill(0xc1);
const dirs: string[] = [];
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), 'qc-privval-'));
  dirs.push(d);
  return d;
};
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let keysP: Promise<[SuiteKeys, SuiteKeys]> | undefined;
const getKeys = (): Promise<[SuiteKeys, SuiteKeys]> => (keysP ??= Promise.all([suiteKeygen(backend, QC_SUITE_1), suiteKeygen(backend, QC_SUITE_1)]));

/** A fresh directory holding the first test key, with that key's consensus key. */
const setup = async (): Promise<{ dir: string; consKey: Bytes }> => {
  const [k1] = await getKeys();
  const dir = await tmp();
  const consKey = await FilePrivVal.addKeyFile(dir, k1);
  return { dir, consKey };
};

type V = Omit<Vote, 'signature'>;
/** type 1 is a prevote (step 2), type 2 a precommit (step 3). */
const vote = (height: bigint, round: number, type: 1 | 2 = 1, ts = 1000n): V => ({
  type,
  height,
  round,
  blockId: new Uint8Array(32).fill(9),
  timestampMs: ts,
  validatorAddress: new Uint8Array(20),
  validatorIndex: 0,
});
const proposal = (height: bigint, round: number, ts = 1000n) => ({ height, round, polRound: -1, blockId: new Uint8Array(32).fill(5), timestampMs: ts });

const rejects = (p: Promise<unknown>, code: string): Promise<void> =>
  assert.rejects(p, (e: unknown) => e instanceof PrivValError && e.code === code, `expected PrivValError ${code}`);

test('refuses to sign lower height/round/step', async () => {
  const { dir, consKey } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  try {
    const sig = await pv.signVote(chainId, vote(5n, 1, 1), consKey); // prevote at (5,1,2)
    assert.equal(sig.length, 19533);
    assert.equal(await consVerify(backend, consKey, voteSignBytes(chainId, vote(5n, 1, 1)), CTX.cons, sig), true);
    await rejects(pv.signVote(chainId, vote(4n, 9, 2), consKey), 'REGRESSION'); // lower height
    await rejects(pv.signVote(chainId, vote(5n, 0, 2), consKey), 'REGRESSION'); // lower round
    await rejects(pv.signProposal(chainId, proposal(5n, 1), consKey), 'REGRESSION'); // lower step (proposal is step 1)
    await pv.signVote(chainId, vote(5n, 1, 2), consKey); // higher step signs
    await rejects(pv.signVote(chainId, vote(5n, 1, 1), consKey), 'REGRESSION'); // back down a step
  } finally {
    await pv.close();
  }
});

test('same sign bytes return the stored signature', async () => {
  const { dir, consKey } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  let first: Bytes;
  try {
    first = await pv.signVote(chainId, vote(3n, 0), consKey);
    const again = await pv.signVote(chainId, { ...vote(3n, 0), validatorIndex: 7 }, consKey); // the index is not signed
    assert.ok(equal(first, again));
  } finally {
    await pv.close();
  }
  const reopened = await FilePrivVal.open(dir, backend); // the stored signature survives a restart
  try {
    assert.ok(equal(await reopened.signVote(chainId, vote(3n, 0), consKey), first));
  } finally {
    await reopened.close();
  }
});

test('lastSignedMessage exposes only detached, journal-bound vote material', async () => {
  const { dir, consKey } = await setup();
  const digest = new Uint8Array(48).fill(0x6d);
  const message = vote(13n, 2, 2, 7000n);
  const pv = await FilePrivVal.open(dir, backend, { chainId });
  const signature = await pv.signVote(chainId, message, consKey, digest);
  const first = pv.lastSignedMessage();
  assert.ok(first);
  assert.deepEqual(Object.keys(first).sort(), ['chainId', 'height', 'journalHash', 'round', 'signBytes', 'signature', 'step'].sort());
  assert.equal(first.height, 13n);
  assert.equal(first.round, 2);
  assert.equal(first.step, 3);
  assert.deepEqual(first.chainId, chainId);
  assert.deepEqual(first.journalHash, digest);
  assert.deepEqual(first.signBytes, voteSignBytes(chainId, message));
  assert.deepEqual(first.signature, signature);
  assert.equal(await consVerify(backend, consKey, first.signBytes, CTX.cons, first.signature), true);
  first.chainId.fill(0);
  first.journalHash.fill(0);
  first.signBytes.fill(0);
  first.signature.fill(0);
  const second = pv.lastSignedMessage();
  assert.ok(second);
  assert.deepEqual(second.chainId, chainId);
  assert.deepEqual(second.journalHash, digest);
  assert.deepEqual(second.signBytes, voteSignBytes(chainId, message));
  assert.deepEqual(second.signature, signature);
  await pv.close();

  const reopened = await FilePrivVal.open(dir, backend, { chainId });
  try {
    assert.deepEqual(reopened.lastSignedMessage()?.signature, signature);
    await reopened.signProposal(chainId, proposal(14n, 0), consKey, digest);
    assert.equal(reopened.lastSignedMessage(), null, 'proposal sign bytes do not contain the proposal needed for replay');
  } finally {
    await reopened.close();
  }
});

test('conflicting vote at same HRS is refused', async () => {
  const { dir, consKey } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  try {
    const first = await pv.signVote(chainId, vote(8n, 2, 2, 1000n), consKey);
    await rejects(pv.signVote(chainId, vote(8n, 2, 2, 1001n), consKey), 'CONFLICT'); // only the timestamp differs
    await rejects(pv.signVote(chainId, { ...vote(8n, 2, 2), blockId: null }, consKey), 'CONFLICT'); // nil vs block
    assert.ok(equal(await pv.signVote(chainId, vote(8n, 2, 2, 1000n), consKey), first)); // the original still answers
  } finally {
    await pv.close();
  }
});

test('concurrent requests at the same HRS: one signs, the other is a CONFLICT', async () => {
  const { dir, consKey } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  try {
    const results = await Promise.allSettled([pv.signVote(chainId, vote(2n, 0, 1, 1n), consKey), pv.signVote(chainId, vote(2n, 0, 1, 2n), consKey)]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.ok(results[1].status === 'rejected' && results[1].reason instanceof PrivValError && results[1].reason.code === 'CONFLICT');
  } finally {
    await pv.close();
  }
});

test('second open with lock held fails', async () => {
  const { dir } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  try {
    await rejects(FilePrivVal.open(dir, backend), 'LOCKED');
  } finally {
    await pv.close();
  }
  await (await FilePrivVal.open(dir, backend)).close(); // close released the lock
});

test('a lock from another host is never reclaimed', async () => {
  const { dir } = await setup();
  await writeFile(join(dir, 'privval.lock'), JSON.stringify({ pid: 999999, host: `${hostname()}-elsewhere`, timeMs: 1 }));
  await rejects(FilePrivVal.open(dir, backend), 'LOCKED');
  await writeFile(join(dir, 'privval.lock'), 'not json');
  await rejects(FilePrivVal.open(dir, backend), 'LOCKED');
});

/** The pid of a process that has already exited. */
const deadPid = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', '']);
    c.on('error', reject);
    c.on('exit', () => resolve(c.pid as number));
  });

test('stale lock from a dead pid on this host is reclaimed', async () => {
  const { dir } = await setup();
  await writeFile(join(dir, 'privval.lock'), JSON.stringify({ pid: await deadPid(), host: hostname(), timeMs: 1 }));
  const logs: string[] = [];
  const pv = await FilePrivVal.open(dir, backend, { log: (m) => logs.push(m) });
  try {
    assert.equal(logs.length, 1);
    assert.match(logs[0] as string, /stale/i);
    const lock = JSON.parse(await readFile(join(dir, 'privval.lock'), 'utf8')) as { pid: number };
    assert.equal(lock.pid, process.pid);
  } finally {
    await pv.close();
  }
});

test('two concurrent opens over a stale lock: exactly one wins', async () => {
  const { dir } = await setup();
  for (let i = 0; i < 20; i++) {
    await writeFile(join(dir, 'privval.lock'), JSON.stringify({ pid: await deadPid(), host: hostname(), timeMs: 1 }));
    const rs = await Promise.allSettled([FilePrivVal.open(dir, backend, { log: () => {} }), FilePrivVal.open(dir, backend, { log: () => {} })]);
    const won = rs.filter((r) => r.status === 'fulfilled');
    assert.equal(won.length, 1, `run ${i}: exactly one opener must win`);
    const lost = rs.find((r) => r.status === 'rejected');
    assert.ok(lost?.status === 'rejected' && lost.reason instanceof PrivValError && lost.reason.code === 'LOCKED');
    for (const r of won) if (r.status === 'fulfilled') await r.value.close();
    await assert.rejects(stat(join(dir, 'privval.lock.reclaim')), { code: 'ENOENT' }); // the mutex never lingers
  }
});

test('an unverifiable reclaim lock is preserved by both open and forceUnlock', async () => {
  const { dir } = await setup();
  await writeFile(join(dir, 'privval.lock'), JSON.stringify({ pid: await deadPid(), host: hostname(), timeMs: 1 }));
  await writeFile(join(dir, 'privval.lock.reclaim'), '');
  await rejects(FilePrivVal.open(dir, backend, { log: () => {} }), 'LOCKED');
  await rejects(FilePrivVal.forceUnlock(dir), 'LOCKED');
  assert.ok((await stat(join(dir, 'privval.lock.reclaim'))).isFile());
  assert.ok((await stat(join(dir, 'privval.lock'))).isFile());
});

test('consKeys() throws CLOSED after close, and a second close is a no-op', async () => {
  const { dir } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  assert.equal(pv.consKeys().length, 1);
  await pv.close();
  assert.throws(() => pv.consKeys(), (e: unknown) => e instanceof PrivValError && e.code === 'CLOSED');
  await pv.close();
});

test('restart after a hard kill (no close) succeeds and does not double-sign', async () => {
  const { dir, consKey } = await setup();
  const script = fileURLToPath(new URL('./privval-child.ts', import.meta.url));
  const child = spawn(process.execPath, [script, dir, hex(chainId), hex(consKey), '11', '0', '1000'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const childSig = await new Promise<Bytes>((resolve, reject) => {
    let buf = '';
    child.on('error', reject);
    child.on('exit', () => reject(new Error('child exited before signing')));
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /SIGNED ([0-9a-f]+)\n/.exec(buf);
      if (m !== null) resolve(fromHex(m[1] as string));
    });
  });
  child.kill('SIGKILL'); // no close(): the lock file stays behind
  await exited;
  assert.ok((await stat(join(dir, 'privval.lock'))).isFile());

  const logs: string[] = [];
  const pv = await FilePrivVal.open(dir, backend, { log: (m) => logs.push(m) });
  try {
    assert.equal(logs.length, 1); // the stale lock was reclaimed and logged
    assert.ok(equal(await pv.signVote(chainId, vote(11n, 0, 1, 1000n), consKey), childSig)); // same bytes: the stored signature
    await rejects(pv.signVote(chainId, vote(11n, 0, 1, 1001n), consKey), 'CONFLICT'); // different bytes: never a second signature
    await rejects(pv.signVote(chainId, vote(10n, 0, 1, 1000n), consKey), 'REGRESSION');
  } finally {
    await pv.close();
  }
});

test('takeover from handover keeps the HRS floor', async () => {
  const [k1] = await getKeys();
  const { dir: dirA, consKey } = await setup();
  const dirB = await tmp();
  const target = await FilePrivVal.prepareTakeover(dirB, chainId);
  await FilePrivVal.addKeyFile(dirB, k1);
  await rejects(FilePrivVal.open(dirB, backend, { chainId }), 'HANDED_OVER');
  const handoverFile = join(await tmp(), 'handover.json');

  const a = await FilePrivVal.open(dirA, backend);
  const signed = await a.signVote(chainId, vote(7n, 0, 2), consKey); // precommit at (7,0,3)
  await a.handover(handoverFile, target);
  await rejects(a.signVote(chainId, vote(8n, 0, 1), consKey), 'CLOSED');
  await rejects(FilePrivVal.open(dirA, backend), 'HANDED_OVER'); // the old machine can never sign again by accident

  await rejects(FilePrivVal.open(dirB, backend, { takeover: join(dirB, 'missing.json') }), 'BAD_HANDOVER');
  const b = await FilePrivVal.open(dirB, backend, { takeover: handoverFile });
  try {
    assert.equal(b.lastSignedHeight(), 7n);
    await rejects(b.signVote(chainId, vote(7n, 0, 1), consKey), 'REGRESSION'); // below the floor
    await rejects(b.signVote(chainId, vote(7n, 0, 2, 5000n), consKey), 'CONFLICT'); // the floor's own HRS, other bytes
    assert.ok(equal(await b.signVote(chainId, vote(7n, 0, 2), consKey), signed)); // the floor's own bytes: stored signature
    const next = await b.signVote(chainId, vote(8n, 0, 1), consKey);
    assert.equal(await consVerify(backend, consKey, voteSignBytes(chainId, vote(8n, 0, 1)), CTX.cons, next), true);
  } finally {
    await b.close();
  }
  // The floor was persisted on B and B is no longer marked handed over.
  const c = await FilePrivVal.open(dirB, backend);
  try {
    await rejects(c.signVote(chainId, vote(7n, 0, 2), consKey), 'REGRESSION');
  } finally {
    await c.close();
  }
  // An already consumed transfer cannot open this directory again.
  await rejects(FilePrivVal.open(dirB, backend, { takeover: handoverFile }), 'BAD_HANDOVER');

  const returnTarget = await FilePrivVal.prepareTakeover(dirA, chainId);
  const returnFile = join(await tmp(), 'return.json');
  const returning = await FilePrivVal.open(dirB, backend, { chainId });
  await returning.handover(returnFile, returnTarget);
  const restored = await FilePrivVal.open(dirA, backend, { chainId, takeover: returnFile });
  try {
    assert.equal(restored.lastSignedHeight(), 8n);
  } finally {
    await restored.close();
  }
});

test('takeover requires the destination challenge and the complete key set', async () => {
  const [k1] = await getKeys();
  const { dir: dirA } = await setup();
  const dirB = await tmp();
  const target = await FilePrivVal.prepareTakeover(dirB, chainId);
  const wrongDir = await tmp();
  await FilePrivVal.prepareTakeover(wrongDir, chainId);
  await FilePrivVal.addKeyFile(wrongDir, k1);
  const handoverFile = join(await tmp(), 'handover.json');
  const a = await FilePrivVal.open(dirA, backend, { chainId });
  await a.handover(handoverFile, target); // nothing signed yet
  await rejects(FilePrivVal.open(wrongDir, backend, { takeover: handoverFile }), 'BAD_HANDOVER');
  await rejects(FilePrivVal.open(dirB, backend, { takeover: handoverFile }), 'NO_KEY');
  await FilePrivVal.addKeyFile(dirB, k1);
  await (await FilePrivVal.open(dirB, backend, { takeover: handoverFile })).close();
});

test('an export error leaves the source retired and the persisted transfer can be exported again', async () => {
  const [k1] = await getKeys();
  const { dir, consKey } = await setup();
  const dest = await tmp();
  const target = await FilePrivVal.prepareTakeover(dest, chainId);
  await FilePrivVal.addKeyFile(dest, k1);
  const exportDir = await tmp();
  const occupied = join(exportDir, 'already-present.json');
  await writeFile(occupied, 'existing file');
  const first = await FilePrivVal.open(dir, backend, { chainId });
  await assert.rejects(first.handover(occupied, target), { code: 'EEXIST' });
  assert.equal(await readFile(occupied, 'utf8'), 'existing file');
  await rejects(first.signVote(chainId, vote(1n, 0), consKey), 'CLOSED');
  await rejects(FilePrivVal.open(dir, backend), 'HANDED_OVER');

  const output = join(exportDir, 'handover.json');
  await FilePrivVal.resumeHandover(dir, output);
  const next = await FilePrivVal.open(dest, backend, { chainId, takeover: output });
  try {
    assert.equal(next.lastSignedHeight(), null);
    assert.equal((await next.signVote(chainId, vote(1n, 0), consKey)).length, 19533);
  } finally {
    await next.close();
  }
});

test('signs with the key matching the requested consKey and refuses an unknown one', async () => {
  const [, k2] = await getKeys();
  const { dir, consKey: ck1 } = await setup();
  const pv = await FilePrivVal.open(dir, backend);
  try {
    assert.equal(pv.consKeys().length, 1);
    const ck2 = await FilePrivVal.addKeyFile(dir, k2); // rotation: the new key arrives while the node runs
    assert.equal(ck2.length, 2000);
    assert.ok(!equal(ck1, ck2));
    assert.equal(pv.consKeys().length, 1); // not scanned until needed
    const s2 = await pv.signVote(chainId, vote(20n, 0), ck2); // rescan finds the new key
    assert.equal(pv.consKeys().length, 2);
    assert.equal(await consVerify(backend, ck2, voteSignBytes(chainId, vote(20n, 0)), CTX.cons, s2), true);
    assert.equal(await consVerify(backend, ck1, voteSignBytes(chainId, vote(20n, 0)), CTX.cons, s2), false);
    await rejects(pv.signVote(chainId, vote(20n, 0), ck1), 'CONFLICT');
    const unknown = new Uint8Array(2000).fill(3);
    await rejects(pv.signVote(chainId, vote(21n, 0), unknown), 'NO_KEY');
    await rejects(pv.signProposal(chainId, proposal(21n, 0), unknown), 'NO_KEY');
    // The refusal signed nothing and did not move the floor: height 21 still signs with a loaded key.
    const s1 = await pv.signProposal(chainId, proposal(21n, 0), ck1);
    assert.equal(s1.length, 19533);
  } finally {
    await pv.close();
  }
  await stat(join(dir, 'priv_validator_key.json'));
  await stat(join(dir, 'priv_validator_key.1.json')); // the second key got the next free name
  await assert.rejects(FilePrivVal.addKeyFile(dir, { ...k2, suiteId: 2 }), RangeError);
});

test('a corrupt, truncated or missing state file refuses to open an existing signer', async () => {
  const { dir } = await setup();
  const path = join(dir, 'privval_state.json');
  const complete = await readFile(path, 'utf8');
  for (const bad of ['', complete.slice(0, -1), complete.replace('"pending":null', `"pending":"${'0'.repeat(64)}"`), '{"height":"3","round":0,"step":9,"signBytesHex":"00","signatureHex":"00","handedOver":false}']) {
    await writeFile(path, bad);
    await rejects(FilePrivVal.open(dir, backend), 'STATE_CORRUPT');
  }
  await rm(path);
  await rejects(FilePrivVal.open(dir, backend), 'STATE_CORRUPT');
  const [, k2] = await getKeys();
  await rejects(FilePrivVal.addKeyFile(dir, k2), 'STATE_CORRUPT');
  await writeFile(path, complete);
  await (await FilePrivVal.open(dir, backend)).close();
});

test('a signed legacy floor migrates with its verified chain and key', async () => {
  const { dir, consKey } = await setup();
  const path = join(dir, 'privval_state.json');
  const first = await FilePrivVal.open(dir, backend);
  const v = vote(3n, 1);
  const sig = await first.signVote(chainId, v, consKey);
  await first.close();
  await writeFile(path, JSON.stringify({
    height: '3', round: 1, step: 2, signBytesHex: hex(voteSignBytes(chainId, v)), signatureHex: hex(sig), handedOver: false,
  }));
  const anotherChain = new Uint8Array(48).fill(4);
  await rejects(FilePrivVal.open(dir, backend, { chainId: anotherChain }), 'CHAIN_MISMATCH');
  const migrated = await FilePrivVal.open(dir, backend, { chainId });
  try {
    assert.equal(migrated.lastSignedHeight(), 3n);
    assert.deepEqual(await migrated.signVote(chainId, v, consKey), sig);
    await rejects(migrated.signVote(anotherChain, vote(4n, 0), consKey), 'CHAIN_MISMATCH');
    assert.equal((JSON.parse(await readFile(path, 'utf8')) as { version: number }).version, 2);
  } finally {
    await migrated.close();
  }
});

test('an unwritable signing state releases no signature and closes the signer', async () => {
  const { dir, consKey } = await setup();
  const pv = await FilePrivVal.open(dir, backend, { chainId });
  const path = join(dir, 'privval_state.json');
  await rm(path);
  await mkdir(path);
  await assert.rejects(pv.signVote(chainId, vote(1n, 0), consKey));
  await rejects(pv.signVote(chainId, vote(2n, 0), consKey), 'CLOSED');
  assert.throws(() => pv.lastSignedHeight(), (e: unknown) => e instanceof PrivValError && e.code === 'CLOSED');
  await pv.close();
});

test('forceUnlock removes a provably stale lock and preserves a live signer', async () => {
  const { dir } = await setup();
  assert.equal(await FilePrivVal.forceUnlock(dir), false);
  const pv = await FilePrivVal.open(dir, backend);
  try {
    await rejects(FilePrivVal.forceUnlock(dir), 'LOCKED');
    await rejects(FilePrivVal.open(dir, backend), 'LOCKED');
  } finally {
    await pv.close();
  }
  await writeFile(join(dir, 'privval.lock'), JSON.stringify({ pid: await deadPid(), host: hostname(), timeMs: 1 }));
  assert.equal(await FilePrivVal.forceUnlock(dir), true);
  await (await FilePrivVal.open(dir, backend)).close();
});
