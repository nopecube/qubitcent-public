import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DEFAULT_PARAMS, paramsToJson, QC_SUITE_1, encodePolicy, hex } from '@qubitcent/core';
import { inspectTestnetGenesis } from '../src/trust/testnet-roster.ts';
import { loadPlan, reviewTestnetWindow } from '../src/testnet-window.ts';

const start = Date.UTC(2024, 1, 1);
const DAY = 86_400_000;
const now = start + 30 * DAY + 5_000;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const owners = ['alpha', 'beta'];
const date = (n: number) => new Date(start + n * DAY).toISOString().slice(0, 10);

// The packet uses illustrative public shapes only. No process signs a block or contacts an operator.
async function fixture(t: TestContext, mode = 'public-testnet') {
  const dir = await mkdtemp(join(tmpdir(), 'qc-window-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function save(name: string, data: unknown) {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    await writeFile(join(dir, name), text);
    return hash(text);
  }
  const validators = Array.from({ length: 64 }, (_, n) => ({
    operatorPolicy: hex(encodePolicy({
      suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(n + 1), pkB: new Uint8Array(48).fill(n + 1),
    })),
    consKey: hex(new Uint8Array(2000).fill(n + 89)), selfBond: '1000000000000',
  }));
  const genesis = {
    chainName: 'window-fixture', networkProfile: 'testnet', addressHrp: 'tqc',
    genesisTimeMs: start, params: paramsToJson(DEFAULT_PARAMS), genesisSupply: '64000000000000',
    reserve: '0', accounts: validators.map(v => ({ policy: v.operatorPolicy, balance: '0' })), validators,
  };
  const roster = await inspectTestnetGenesis(JSON.stringify(genesis));
  roster.validators.forEach((v, n) => Object.assign(v, {
    publicIdentity: 'lab' + n, controlGroup: 'ctrl' + n, failureDomain: 'domain' + n,
    identityEvidenceSha256: hash(String(n)), reviewedBy: 'reader',
  }));
  const plan = {
    schema: 'qubitcent-window/1', mode, startUtc: date(0), chainId: roster.chainId,
    genesisSha256: await save('genesis.json', genesis), rosterSha256: await save('testnet-operators.json', roster),
    profileSha256: await save('profile.md', 'fixture'), commit: '1'.repeat(40),
    observers: owners.map(operator => ({ operator, domain: operator, origin: 'https://' + operator + '.example' })),
    peakPerMinute: 1, maxCommitMs: 1000, maxReceiptMs: 1500,
  };
  const planSha256 = await save('plan.json', plan);
  const map = <T>(value: T) => Object.fromEntries(roster.validators.map(v => [v.consensusAddress, value]));
  const id = (n: number) => createHash('sha3-384').update(String(n)).digest('hex');
  async function day(i: number, peak = true, doubleBatch = false) {
    const key = date(i);
    const at = start + i * DAY;
    const blockId = (n: number) => hash('block-' + n);
    const first = i ? 1440 + i : 1;
    const count = i ? 1 : 1440;
    const blocks = Array.from({ length: count }, (_, index) => {
      const h = first + index;
      const timeMs = at + index * 60_000;
      const batch = h === 2 || h === 6 || h === 10;
      return {
        height: String(h), blockHash: blockId(h), previousHash: h === 1 ? '0'.repeat(64) : blockId(h - 1),
        successorHash: blockId(h + 1), timeMs,
        txIds: Array.from({ length: doubleBatch && h === 2 ? 64 : batch ? 32 : peak || h !== 500 ? 1 : 0 }, (_, j) => id(h * 64 + j)),
      };
    });
    const observers = await Promise.all(owners.map(async operator => {
      const header = {
        schema: 'qubitcent-observer/1', operator, day: key, chainId: roster.chainId, planSha256,
        previousTimeMs: i === 0 ? null : at - (i === 1 ? 60_000 : DAY), successorTimeMs: at + DAY,
      };
      return { operator, sha256: await save(key + '.' + operator + '.ndjson',
        [header, ...blocks].map(v => JSON.stringify(v) + '\n').join('')) };
    }));
    const subs = blocks.flatMap(b => b.txIds.map((txId, j) => ({
      txId, submittedMs: b.timeMs, accepted: true, height: b.height, committedMs: b.timeMs + (j < 32 ? 100 : 250), receiptMs: b.timeMs + 300,
    })));
    const reconnects = i ? [] : [1, 5, 9].map(n => {
      const { timeMs, txIds, height, blockHash } = blocks[n]!;
      return { isolatedMs: timeMs - 1, healthyMs: timeMs, convergedMs: timeMs + 120_000,
        height, blockHash, validators: map(blockHash), txIds };
    });
    const { height, blockHash } = blocks[0]!;
    const daily = {
      day: key, planSha256, observers, submissionsSha256: await save(key + '.submissions.ndjson',
        subs.map(s => JSON.stringify(s) + '\n').join('')), reviewSha256: await save(key + '.md', 'review ' + key),
      reviewedBy: 'duty-reviewer', incident: 'none', resources: {
        cpuPeakBps: 1810, ramPeakBytes: 1_200_000, diskGrowthBytes: 128, bytesPerPeer: map(12),
      }, reconnects,
      recoveries: i ? [] : [{
        height, blockHash, sourceMachine: 'store-a', targetMachine: 'store-b', archiveRestored: true,
        signerFenced: true, powerLossRecovered: true, boundaryRollback: false, concurrentSigning: false,
        observers: Object.fromEntries(owners.map(o => [o, { emptyStart: true, snapshotBytes: 1, p2pBytes: 2, blockHash }])),
      }],
    };
    await save(key + '.json', daily);
    return daily;
  }
  return { dir, save, plan, day, check: () => reviewTestnetWindow(dir, false, now) };
}

test('thirty closed UTC days across leap day produce a review packet with no launch authority', async t => {
  const f = await fixture(t);
  const plan = await loadPlan(f.dir);
  assert.equal(plan.dates.length, 30);
  assert.equal(plan.dates.at(-1), '2024-03-01');
  assert.equal((await f.check()).status, 'pending');
  for (let i = 0; i < 30; i++) await f.day(i);
  const report = await f.check();
  assert.ok('heights' in report);
  assert.equal(report.status, 'review-required');
  assert.equal(report.launchAuthorized, false);
  assert.equal(report.sustainedMinutes, 1440 + 1);
  assert.equal(report.heights, 1469);
  assert.equal(report.reconnects, 3);
  assert.deepEqual(report.receiptMs, { p50: 300, p95: 300, p99: 300, worst: 300 });
  await assert.rejects(reviewTestnetWindow(f.dir, false, now - 5001), /has not closed/);
  await rm(join(f.dir, date(14) + '.json'));
  await assert.rejects(f.check(), /consecutive/);
});

test('rehearsals and missing peak minutes do not count as a completed public packet', async t => {
  const f = await fixture(t, 'rehearsal');
  const d = await f.day(0, false);
  const report = await f.check();
  assert.ok('missing' in report);
  assert.equal(report.status, 'pending');
  assert.ok(report.missing?.includes('public campaign evidence'));
  assert.ok(report.missing?.includes('24 hours at peak'));
  await f.save(date(0) + '.json', { ...d, incident: 'reset' });
  await assert.rejects(f.check(), /fresh window/);
  await f.save('plan.json', { ...f.plan, commit: '2'.repeat(40) });
  await assert.rejects(f.check(), /plan mismatch/);
  await f.save('plan.json', { ...f.plan, observers: [f.plan.observers[0], f.plan.observers[0]] });
  await assert.rejects(f.check(), /distinct observer/);
  await f.save('plan.json', { ...f.plan, genesisSha256: hash('other') });
  await assert.rejects(f.check(), /genesis SHA/);
});

test('archive digests, independent observers, submitted IDs and all 64 reconnection reports are required', async t => {
  const f = await fixture(t);
  const d = await f.day(0);
  const name = date(0) + '.json';
  const beta = date(0) + '.beta.ndjson';
  const archived = await readFile(join(f.dir, beta), 'utf8');
  const original = d.observers[1]!.sha256;
  d.observers[1]!.sha256 = hash('wrong');
  await f.save(name, d);
  await assert.rejects(f.check(), /SHA-256 mismatch/);
  d.observers[1]!.sha256 = await f.save(beta, archived.replace('"height":"2"', '"height":"4"'));
  await f.save(name, d);
  await assert.rejects(f.check(), /non-contiguous/);
  d.observers[1]!.sha256 = await f.save(beta, archived.replace(d.reconnects[0]!.txIds[0]!, 'a'.repeat(96)));
  await f.save(name, d);
  await assert.rejects(f.check(), /observers disagree/);
  d.observers[1]!.sha256 = await f.save(beta, archived);
  assert.equal(d.observers[1]!.sha256, original);
  d.reconnects[0]!.convergedMs++;
  await f.save(name, d);
  await assert.rejects(f.check(), /120 s/);
  d.reconnects[0]!.convergedMs--;
  const [address] = Object.keys(d.reconnects[0]!.validators);
  d.reconnects[0]!.validators[address!] = hash('diverged');
  await f.save(name, d);
  await assert.rejects(f.check(), /disagreement/);
  const submissions = date(0) + '.submissions.ndjson';
  const text = await readFile(join(f.dir, submissions), 'utf8');
  d.submissionsSha256 = await f.save(submissions, text.split('\n').slice(1).join('\n'));
  await f.save(name, d);
  await assert.rejects(f.check(), /unknown, duplicate/);
});

test('a late block may contain a payment submitted on the following UTC day', async t => {
  const f = await fixture(t);
  const first = await f.day(0);
  const file = date(0) + '.submissions.ndjson';
  const lines = (await readFile(join(f.dir, file), 'utf8')).trimEnd().split('\n');
  const late = JSON.parse(lines.pop()!);
  first.submissionsSha256 = await f.save(file, lines.join('\n') + '\n');
  await f.save(date(0) + '.json', first);
  const pending = await f.check();
  assert.ok('unmatched' in pending && pending.status === 'pending' && pending.unmatched === 1);
  assert.ok(pending.missing?.includes('payment reconciliation'));

  const next = await f.day(1);
  await assert.rejects(f.check(), /unmatched payment at UTC boundary/);
  const nextFile = date(1) + '.submissions.ndjson';
  const normal = await readFile(join(f.dir, nextFile), 'utf8');
  Object.assign(late, { submittedMs: start + DAY, committedMs: start + DAY + 100, receiptMs: start + DAY + 300 });
  async function setLate(changes: Record<string, unknown>) {
    next.submissionsSha256 = await f.save(nextFile, JSON.stringify({ ...late, ...changes }) + '\n' + normal);
    await f.save(date(1) + '.json', next);
  }
  await setLate({ height: '1441' });
  await assert.rejects(f.check(), /misplaced payment/);
  await setLate({ accepted: false, height: null, committedMs: null, receiptMs: null });
  await assert.rejects(f.check(), /rejected payment in archive/);
  await setLate({});
  const reconciled = await f.check();
  assert.ok('unmatched' in reconciled && reconciled.closedDays === 2 && reconciled.unmatched === 0);
  assert.equal(reconciled.accepted, 1440 + 3 * 31 + 1);
});

test('the final day cannot carry an unexplained payment into a new window', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 29; i++) await f.day(i);
  const last = await f.day(29);
  last.submissionsSha256 = await f.save(date(29) + '.submissions.ndjson', '');
  await f.save(date(29) + '.json', last);
  await assert.rejects(f.check(), /window ended with unreconciled payments/);
});

test('reconnects require separate increasing heights and commits inside each measured interval', async t => {
  const f = await fixture(t);
  const day = await f.day(0);
  const name = date(0) + '.json';
  const trial = day.reconnects[0]!;
  const healthyMs = trial.healthyMs;
  trial.healthyMs = healthyMs + 101;
  await f.save(name, day);
  await assert.rejects(f.check(), /outside recovery interval/);
  trial.healthyMs = healthyMs;
  trial.convergedMs = healthyMs + 99;
  await f.save(name, day);
  await assert.rejects(f.check(), /outside recovery interval/);
  // The block's header comes from the predecessor. Only the observed commit is at the recovery boundary.
  trial.healthyMs = trial.convergedMs = healthyMs + 100;
  await f.save(name, day);
  const report = await f.check();
  assert.ok('reconnects' in report && report.reconnects === 3);
  // Even disjoint ID sets with plausible timestamps cannot count a block as two recoveries.
  const split = await f.day(0, true, true);
  const first = split.reconnects[0]!;
  first.convergedMs = healthyMs + 100;
  split.reconnects[1] = { ...first, txIds: first.txIds.splice(32),
    isolatedMs: healthyMs + 200, healthyMs: healthyMs + 201, convergedMs: healthyMs + 250 };
  assert.equal(first.txIds.length, 32);
  assert.equal(split.reconnects[1].txIds.length, 32);
  await f.save(name, split);
  await assert.rejects(f.check(), /increasing recovery heights/);
});

test('an accepted submission before midnight may commit in the next archive', async t => {
  const f = await fixture(t);
  const first = await f.day(0);
  const next = await f.day(1);
  await rm(join(f.dir, date(1) + '.json'));
  const previousFile = date(0) + '.submissions.ndjson';
  const nextFile = date(1) + '.submissions.ndjson';
  const previous = await readFile(join(f.dir, previousFile), 'utf8');
  const transfer = JSON.parse(await readFile(join(f.dir, nextFile), 'utf8'));
  transfer.submittedMs = start + DAY - 50;
  first.submissionsSha256 = await f.save(previousFile, previous + JSON.stringify(transfer) + '\n');
  await f.save(date(0) + '.json', first);
  const pending = await f.check();
  assert.ok('unmatched' in pending && pending.status === 'pending' && pending.unmatched === 1);
  next.submissionsSha256 = await f.save(nextFile, '');
  await f.save(date(1) + '.json', next);
  const reconciled = await f.check();
  assert.ok('unmatched' in reconciled && reconciled.unmatched === 0 && reconciled.closedDays === 2);
});
