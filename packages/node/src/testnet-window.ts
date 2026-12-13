/** Offline review of public operator evidence. No consensus or release authority. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  canonicalJson, chainIdOf, checkGenesisSupply, checkGenesisValidatorAllocations,
  hex, parseGenesis, registryForProfile, U64_MAX,
} from '@qubitcent/core';
import { reviewTestnetRoster } from './trust/testnet-roster.ts';
import { rejectDuplicateNames } from './trust/genesis-endorsements.ts';

const DAY = 86_400_000;
const DAYS = 30;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Row = Record<string, unknown>;
function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function object(value: unknown, fields: string): Row {
  requireThat(typeof value === 'object' && value && !Array.isArray(value), 'expected object');
  const keys = fields.split(' ');
  requireThat(Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)), 'expected fields ' + fields);
  return value as Row;
}
function list(value: unknown): unknown[] {
  requireThat(Array.isArray(value), 'expected array');
  return value;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, 'integer outside range');
  return value;
}
function named(value: unknown): string {
  requireThat(typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value), 'invalid operator or domain label');
  return value;
}
function digest(value: unknown, length = 64): string {
  requireThat(typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value) && /[^0]/.test(value), 'invalid digest');
  return value;
}
function height(value: unknown): bigint {
  requireThat(typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= U64_MAX, 'invalid height');
  return BigInt(value);
}
function parse(bytes: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const data: unknown = JSON.parse(text);
  rejectDuplicateNames(text);
  return data;
}
function matches(actual: string, expected: unknown, name: string) {
  requireThat(actual === digest(expected), name + ' SHA-256 mismatch');
}

// Hash and parse the very same bytes. Only a single record is buffered between chunks.
async function* rows(path: string, expected: unknown) {
  const hash = createHash('sha256');
  let rest = Buffer.alloc(0);
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    const buffer = Buffer.concat([rest, chunk]);
    let pos = 0;
    for (let nl = buffer.indexOf(10); nl >= 0; nl = buffer.indexOf(10, pos)) {
      yield parse(buffer.subarray(pos, nl));
      pos = nl + 1;
    }
    rest = buffer.subarray(pos);
    requireThat(rest.length <= 16 * 1024 * 1024, 'oversized NDJSON record');
  }
  requireThat(rest.length === 0, 'expected LF after NDJSON record');
  matches(hash.digest('hex'), expected, 'archive');
}

function origin(input: unknown): string {
  requireThat(typeof input === 'string', 'missing observer origin');
  const url = new URL(input);
  requireThat(url.protocol === 'https:' && url.origin === input, 'expected canonical HTTPS origin');
  return url.hostname.replace(/\.$/, '');
}

export async function loadPlan(dir: string) {
  const bytes = await readFile(join(dir, 'plan.json'));
  const p = object(parse(bytes), 'schema mode startUtc chainId genesisSha256 rosterSha256 profileSha256 commit observers peakPerMinute maxCommitMs maxReceiptMs');
  requireThat(p.schema === 'qubitcent-window/1' && (p.mode === 'public-testnet' || p.mode === 'rehearsal'), 'invalid schema or mode');
  requireThat(typeof p.startUtc === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.startUtc), 'expected UTC date');
  const start = Date.parse(p.startUtc + 'T00:00:00Z');
  const dates = Array.from({ length: DAYS }, (_, n) => new Date(start + DAY * n).toISOString().slice(0, 10));
  requireThat(dates[0] === p.startUtc, 'invalid calendar date');
  const genesisBytes = await readFile(join(dir, 'genesis.json'));
  matches(sha(genesisBytes), p.genesisSha256, 'genesis');
  const g = parseGenesis(canonicalJson(parse(genesisBytes)));
  requireThat(g.networkProfile === 'testnet' && g.addressHrp === 'tqc', 'expected testnet/tqc');
  requireThat(g.genesisTimeMs <= start, 'first UTC day starts before genesis');
  requireThat(hex(chainIdOf(g)) === p.chainId, 'chainId mismatch');
  checkGenesisSupply(g);
  const validators = checkGenesisValidatorAllocations(g, registryForProfile('testnet')).map(v => v.consensusAddress);
  requireThat(validators.length === 64 && new Set(validators).size === 64, 'window requires 64 distinct validators');
  const roster = await readFile(join(dir, 'testnet-operators.json'));
  matches(sha(roster), p.rosterSha256, 'roster');
  const decode = (value: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  const review = await reviewTestnetRoster(decode(genesisBytes), decode(roster), { campaign: true });
  requireThat(review.result === 'review-required', 'roster blocked');
  const profile = await readFile(join(dir, 'profile.md'));
  requireThat(profile.toString().trim(), 'empty workload profile');
  matches(sha(profile), p.profileSha256, 'profile');
  const observers = list(p.observers).map(value => {
    const o = object(value, 'operator domain origin');
    requireThat(o.operator !== 'submissions', 'reserved archive name');
    return { operator: named(o.operator), domain: named(o.domain), host: origin(o.origin) };
  });
  requireThat(observers.length === 2 && observers[0].operator !== observers[1].operator &&
    observers[0].domain !== observers[1].domain && observers[0].host !== observers[1].host,
  'two distinct observer operators, failure domains and hosts required');
  return {
    mode: p.mode, planSha256: sha(bytes), chainId: digest(p.chainId, 96), commit: digest(p.commit, 40),
    start, dates, validators, operators: observers.map(o => o.operator), genesisTimeMs: g.genesisTimeMs,
    peak: integer(p.peakPerMinute, 1), maxCommit: integer(p.maxCommitMs, 1), maxReceipt: integer(p.maxReceiptMs, 1),
  };
}
type Plan = Awaited<ReturnType<typeof loadPlan>>;
type Block = { height: bigint; blockHash: string; timeMs: number; txIds: string[]; successorHash: string; successorTimeMs: number };

async function inspectObserver(dir: string, plan: Plan, day: string, start: number, operator: string,
  expected: unknown, previous: Block | undefined, now: number, consume?: (block: Block) => void) {
  const hash = createHash('sha256');
  let header: Row | undefined;
  let count = 0;
  let tip = previous;
  for await (const value of rows(join(dir, day + '.' + operator + '.ndjson'), expected)) {
    if (!header) {
      header = object(value, 'schema operator day chainId planSha256 previousTimeMs successorTimeMs');
      requireThat(header.schema === 'qubitcent-observer/1' && header.day === day && header.operator === operator &&
        header.chainId === plan.chainId && header.planSha256 === plan.planSha256, 'observer binding mismatch');
      integer(header.successorTimeMs, start + DAY, now);
      if (header.previousTimeMs !== null) integer(header.previousTimeMs, plan.genesisTimeMs, start - 1);
      hash.update(canonicalJson([header.previousTimeMs, header.successorTimeMs]));
      continue;
    }
    const b = object(value, 'height blockHash previousHash successorHash timeMs txIds');
    const block: Block = {
      height: height(b.height), blockHash: digest(b.blockHash), timeMs: integer(b.timeMs, start, start + DAY - 1),
      txIds: list(b.txIds).map(id => digest(id, 96)), successorHash: digest(b.successorHash),
      successorTimeMs: header.successorTimeMs as number,
    };
    if (block.height === 1n) {
      requireThat(b.previousHash === '0'.repeat(64) && block.timeMs === plan.genesisTimeMs, 'invalid first block');
    } else digest(b.previousHash);
    if (count === 0) {
      requireThat((block.height === 1n) === (header.previousTimeMs === null), 'missing predecessor time');
      if (tip) requireThat(header.previousTimeMs === tip.timeMs && block.timeMs === tip.successorTimeMs, 'day boundary gap');
    }
    if (tip) requireThat(block.height === tip.height + 1n && block.timeMs > tip.timeMs &&
      b.previousHash === tip.blockHash && tip.successorHash === block.blockHash, 'non-contiguous block history');
    requireThat(block.blockHash !== block.successorHash, 'invalid successor');
    hash.update(canonicalJson(b));
    consume?.(block);
    tip = block;
    count++;
  }
  requireThat(tip && count > 0, 'empty observer archive');
  return { hash: hash.digest('hex'), tip, count };
}

function percentiles(samples: number[]) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const at = (p: number) => samples[Math.ceil(samples.length * p / 100) - 1];
  return { p50: at(50), p95: at(95), p99: at(99), worst: at(100) };
}

function drill(row: unknown, plan: Plan, start: number, blocks: Map<bigint, Block>, committedMs: Map<string, number>,
  last: { converged: number; height: bigint }) {
  const trial = object(row, 'isolatedMs healthyMs convergedMs height blockHash validators txIds');
  const isolated = integer(trial.isolatedMs, Math.max(start, last.converged + 1), start + DAY - 1);
  const healthy = integer(trial.healthyMs, isolated + 1, start + DAY - 1);
  const converged = integer(trial.convergedMs, healthy, start + DAY - 1);
  requireThat(converged - healthy <= 120_000, 'convergence exceeded 120 s');
  const block = blocks.get(height(trial.height));
  requireThat(block && block.blockHash === trial.blockHash && block.timeMs <= converged, 'reconnect block mismatch');
  requireThat(block.height > last.height, 'expected increasing recovery heights');
  const reports = object(trial.validators, plan.validators.join(' '));
  requireThat(Object.values(reports).every(v => v === block.blockHash), 'validator tip disagreement');
  const ids = list(trial.txIds).map(id => digest(id, 96));
  requireThat(ids.length === 32 && ids.every(id => block.txIds.includes(id)) &&
    new Set(ids).size === 32, 'expected 32 fresh payments in the recovered block');
  for (const id of ids) {
    const observed = committedMs.get(id);
    requireThat(observed !== undefined && observed >= healthy && observed <= converged, 'payment commit outside recovery interval');
  }
  return { converged, height: block.height };
}

function recovery(row: unknown, plan: Plan, blocks: Map<bigint, Block>) {
  const r = object(row, 'height blockHash sourceMachine targetMachine archiveRestored signerFenced powerLossRecovered boundaryRollback concurrentSigning observers');
  const block = blocks.get(height(r.height));
  requireThat(block && r.blockHash === block.blockHash && named(r.sourceMachine) !== named(r.targetMachine) &&
    r.archiveRestored === true && r.signerFenced === true && r.powerLossRecovered === true &&
    r.boundaryRollback === false && r.concurrentSigning === false, 'failed recovery drill');
  const witnesses = object(r.observers, plan.operators.join(' '));
  for (const value of Object.values(witnesses)) {
    const w = object(value, 'emptyStart snapshotBytes p2pBytes blockHash');
    requireThat(w.emptyStart === true && w.blockHash === block.blockHash, 'observer failed recovery');
    integer(w.snapshotBytes);
    integer(w.p2pBytes, 1);
  }
}

/** A completed packet is ready for independent inspection only. */
export async function reviewTestnetWindow(dir: string, planOnly = false, now = Date.now()) {
  const p = await loadPlan(dir);
  const binding = {
    planSha256: p.planSha256, chainId: p.chainId, commit: p.commit, mode: p.mode,
    dates: p.dates, launchAuthorized: false,
  };
  if (planOnly) return { ...binding, status: 'plan' };
  const files = (await readdir(dir)).filter(s => /^\d{4}-\d{2}-\d{2}\.json$/.test(s)).sort();
  requireThat(files.every((f, i) => f === p.dates[i] + '.json'), 'expected consecutive UTC days starting at plan start');
  const pending = new Map<string, { height: bigint; committedMs: number }>();
  const submitted = new Set<string>();
  // H carries the time of H-1's commit. The last block dated D may include submissions dated D+1.
  const boundary = new Map<string, bigint>();
  const commits: number[] = [];
  const receipts: number[] = [];
  const minutes = Array<number>(DAYS * 1440).fill(0);
  let tip: Block | undefined;
  let lastDrill = { converged: 0, height: 0n };
  let reconnects = 0, recoveries = 0, heights = 0;
  for (const [i, file] of files.entries()) {
    const day = p.dates[i];
    const start = p.start + i * DAY;
    try {
      requireThat(start + DAY <= now, 'UTC day has not closed');
      const d = object(parse(await readFile(join(dir, file))),
        'day planSha256 observers submissionsSha256 reviewSha256 reviewedBy incident resources reconnects recoveries');
      requireThat(d.day === day && d.planSha256 === p.planSha256, 'day or plan mismatch');
      requireThat(d.incident === 'none', 'incident or protocol change requires a fresh window');
      named(d.reviewedBy);
      const review = await readFile(join(dir, day + '.md'));
      requireThat(review.toString().trim(), 'empty daily review');
      matches(sha(review), d.reviewSha256, 'daily review');
      const resources = object(d.resources, 'cpuPeakBps ramPeakBytes diskGrowthBytes bytesPerPeer');
      integer(resources.cpuPeakBps, 0, 10_000);
      integer(resources.ramPeakBytes, 1);
      integer(resources.diskGrowthBytes, Number.MIN_SAFE_INTEGER);
      for (const total of Object.values(object(resources.bytesPerPeer, p.validators.join(' ')))) integer(total);
      for await (const sample of rows(join(dir, day + '.submissions.ndjson'), d.submissionsSha256)) {
        const tx = object(sample, 'txId submittedMs accepted height committedMs receiptMs');
        const id = digest(tx.txId, 96);
        requireThat(!submitted.has(id), 'duplicate submission ID');
        submitted.add(id);
        const at = integer(tx.submittedMs, start, start + DAY - 1);
        if (tx.accepted === false) {
          requireThat(!boundary.has(id), 'rejected payment in archive');
          requireThat(tx.height === null && tx.committedMs === null && tx.receiptMs === null, 'rejected transaction has a receipt');
          continue;
        }
        requireThat(tx.accepted === true, 'unknown submission outcome');
        const committed = integer(tx.committedMs, at, now);
        const receipt = integer(tx.receiptMs, committed, now);
        requireThat(committed - at <= p.maxCommit && receipt - at <= p.maxReceipt, 'latency budget exceeded');
        const h = height(tx.height);
        if (boundary.has(id)) {
          requireThat(boundary.get(id) === h, 'misplaced payment at UTC boundary');
          boundary.delete(id);
        } else pending.set(id, { height: h, committedMs: committed });
        commits.push(committed - at);
        receipts.push(receipt - at);
        minutes[Math.floor((at - p.start) / 60_000)]++;
      }
      requireThat(!boundary.size, 'unmatched payment at UTC boundary');
      const witnesses = list(d.observers);
      requireThat(witnesses.length === 2, 'two archives required');
      const blocks = new Map<bigint, Block>();
      const references = new Set([...list(d.reconnects), ...list(d.recoveries)].map(raw => height((raw as Row).height)));
      const committedMs = new Map<string, number>();
      const capture = (block: Block) => {
        // A further block dated the same day rules out a midnight crossover at the previous height.
        requireThat(!boundary.size, 'unknown, duplicate or misplaced payment');
        const referenced = references.has(block.height);
        if (referenced) blocks.set(block.height, block);
        for (const id of block.txIds) {
          if (!submitted.has(id)) {
            requireThat(!boundary.has(id), 'duplicate payment at UTC boundary');
            boundary.set(id, block.height);
            continue;
          }
          const tx = pending.get(id);
          requireThat(tx?.height === block.height, 'unknown, duplicate or misplaced payment');
          if (referenced) committedMs.set(id, tx.committedMs);
          pending.delete(id);
        }
      };
      const read = (index: number) => {
        const w = object(witnesses[index], 'operator sha256');
        requireThat(w.operator === p.operators[index], 'observer operator mismatch');
        return inspectObserver(dir, p, day, start, p.operators[index], w.sha256, tip, now, index === 0 ? capture : undefined);
      };
      const primary = await read(0);
      const witness = await read(1);
      requireThat(primary.hash === witness.hash, 'independent observers disagree');
      tip = primary.tip;
      heights += primary.count;
      for (const tx of pending.values()) requireThat(tx.height > tip.height, 'unexplained missing accepted payment');
      for (const r of list(d.reconnects)) {
        lastDrill = drill(r, p, start, blocks, committedMs, lastDrill);
        reconnects++;
      }
      for (const r of list(d.recoveries)) {
        recovery(r, p, blocks);
        recoveries++;
      }
    } catch (cause) {
      throw new Error(day + ' ' + (cause as Error).message, { cause });
    }
  }
  const unmatched = pending.size + boundary.size;
  if (files.length === DAYS) requireThat(!unmatched, 'window ended with unreconciled payments');
  let streak = 0, longest = 0;
  for (const total of minutes) {
    streak = total >= p.peak ? streak + 1 : 0;
    longest = Math.max(streak, longest);
  }
  const missing: string[] = [];
  if (files.length < DAYS) missing.push('closed UTC days');
  if (unmatched) missing.push('payment reconciliation');
  if (reconnects < 3) missing.push('three reconnect trials');
  if (recoveries < 1) missing.push('recovery trial');
  if (longest < 1440) missing.push('24 hours at peak');
  if (p.mode === 'rehearsal') missing.push('public campaign evidence');
  return {
    ...binding, status: missing.length ? 'pending' : 'review-required', missing,
    closedDays: files.length, heights, lastHeight: tip?.height.toString() ?? null,
    submitted: submitted.size, accepted: commits.length, unmatched,
    reconnects, recoveries, sustainedMinutes: longest, commitMs: percentiles(commits), receiptMs: percentiles(receipts),
  };
}
