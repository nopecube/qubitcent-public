// Differential fuzzing: core and the independent qce-b decoder must reach the same verdict on any
// input, not only on the recorded vectors. Each case mutates a recorded vector with a seeded
// generator, so a failure names the seed and case needed to reproduce it.
//
//   QC_FUZZ_SEED=1234 QC_FUZZ_CASES=200000 node --test packages/cli/test/differential-fuzz.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { coreVerdict, fromHex, registryForProfile } from '@qubitcent/core';
import type { VectorFile, VectorProfile } from '@qubitcent/core';
import { qceBVerdict } from '../src/vectors.ts';

const VECTOR_DIR = join(import.meta.dirname, '../../../test-vectors/qce1');
const PROFILES: readonly VectorProfile[] = ['devnet', 'testnet'];
// Header fields that steer decoding: magic, format version, chain ID, type, body length.
const HEADER_LEN = 192;
const FIELD_OFFSETS = [0, 4, 6, 54, 188] as const;
const BOUNDARY_BYTES = [0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff] as const;

const seed = Number(process.env.QC_FUZZ_SEED ?? 20261214) >>> 0;
const cases = Number(process.env.QC_FUZZ_CASES ?? 20000);

/** mulberry32: small, fast and identical on every platform. */
function rng(s: number): () => number {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mutation = { name: string; apply: (b: Uint8Array, r: () => number, other: Uint8Array) => Uint8Array };
const int = (r: () => number, n: number): number => Math.floor(r() * n);
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[int(r, xs.length)]!;
/** Positions near the header and near both ends hit more length and boundary checks than uniform picks. */
const position = (r: () => number, len: number): number => {
  if (len === 0) return 0;
  const zone = int(r, 4);
  if (zone === 0) return Math.min(len - 1, int(r, HEADER_LEN));
  if (zone === 1) return Math.min(len - 1, pick(r, FIELD_OFFSETS) + int(r, 4));
  if (zone === 2) return Math.max(0, len - 1 - int(r, 64));
  return int(r, len);
};

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const randomBytes = (r: () => number, n: number): Uint8Array => Uint8Array.from({ length: n }, () => int(r, 256));

const MUTATIONS: readonly Mutation[] = [
  { name: 'flip-bit', apply: (b, r) => { const c = b.slice(); if (c.length) { const i = position(r, c.length); c[i]! ^= 1 << int(r, 8); } return c; } },
  { name: 'set-boundary-byte', apply: (b, r) => { const c = b.slice(); if (c.length) c[position(r, c.length)] = pick(r, BOUNDARY_BYTES); return c; } },
  { name: 'set-random-byte', apply: (b, r) => { const c = b.slice(); if (c.length) c[position(r, c.length)] = int(r, 256); return c; } },
  { name: 'truncate', apply: (b, r) => b.slice(0, position(r, b.length + 1)) },
  { name: 'append', apply: (b, r) => concat(b, randomBytes(r, 1 + int(r, 8))) },
  { name: 'delete-byte', apply: (b, r) => { if (!b.length) return b; const i = position(r, b.length); return concat(b.subarray(0, i), b.subarray(i + 1)); } },
  { name: 'insert-byte', apply: (b, r) => { const i = position(r, b.length + 1); return concat(b.subarray(0, i), randomBytes(r, 1), b.subarray(i)); } },
  {
    name: 'body-length',
    apply: (b, r) => {
      const c = b.slice();
      if (c.length < HEADER_LEN) return c;
      const body = c.length - HEADER_LEN;
      const v = pick(r, [0, 1, body - 1, body, body + 1, 0x7fffffff, 0xffffffff, int(r, 2 ** 32)]) >>> 0;
      new DataView(c.buffer).setUint32(188, v, false);
      return c;
    },
  },
  { name: 'splice', apply: (b, r, other) => concat(b.subarray(0, position(r, b.length + 1)), other.subarray(position(r, other.length + 1))) },
];

/** A thrown exception is a verdict too: both decoders must reject malformed input without throwing. */
function verdict(decode: () => unknown): unknown {
  try {
    return decode();
  } catch (e) {
    return { threw: e instanceof Error ? e.constructor.name : typeof e };
  }
}

test(`core and qce-b agree on ${cases} mutated QCE-1 inputs (seed ${seed})`, () => {
  const files = PROFILES.map((p) => {
    const f = JSON.parse(readFileSync(join(VECTOR_DIR, `${p}.json`), 'utf8')) as VectorFile;
    return { f, registry: registryForProfile(f.profile), chainId: fromHex(f.chainIdHex), seeds: f.vectors.map((v) => ({ name: v.name, bytes: fromHex(v.hex) })) };
  });
  const r = rng(seed);
  const tally = new Map<string, number>();
  for (let i = 0; i < cases; i++) {
    const { f, registry, chainId, seeds } = pick(r, files);
    const base = pick(r, seeds);
    const other = pick(r, seeds).bytes;
    const mutation = pick(r, MUTATIONS);
    // One to three stacked mutations reach states a single edit cannot.
    let bytes = base.bytes;
    const rounds = 1 + int(r, 3);
    for (let k = 0; k < rounds; k++) bytes = (k === 0 ? mutation : pick(r, MUTATIONS)).apply(bytes, r, other);

    const core = verdict(() => coreVerdict(bytes, registry, chainId));
    const b = verdict(() => qceBVerdict(bytes, f));
    if (!isDeepStrictEqual(core, b)) {
      assert.fail(
        `decoders disagree at case ${i} (QC_FUZZ_SEED=${seed}): ${f.profile}/${base.name} after ${mutation.name}` +
        ` + ${rounds - 1} more, ${bytes.length} bytes\ncore:  ${JSON.stringify(core)}\nqce-b: ${JSON.stringify(b)}`,
      );
    }
    assert.ok(!(core as { threw?: string }).threw, `both decoders threw at case ${i} (QC_FUZZ_SEED=${seed})`);
    const key = (core as { ok: boolean; code?: string }).ok ? 'ok' : String((core as { code?: string }).code);
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  // A corpus that only ever hits one rejection would test little. Require a spread of outcomes.
  assert.ok(tally.size >= 5, `too few distinct verdicts: ${JSON.stringify(Object.fromEntries(tally))}`);
  if (process.env.QC_FUZZ_REPORT) console.log(JSON.stringify({ seed, cases, verdicts: Object.fromEntries([...tally].sort((a, b) => b[1] - a[1])) }));
});
