import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeB, encodeAddressB } from '@qubitcent/qce-b';
import { PROFILES, checkVectors, writeVectorFiles } from '../../cli/src/vectors.ts';
import { encodeAddress, fromHex } from '../src/index.ts';
import { fieldsOfDecoded, registryForProfile, staticCheck } from '../src/index.ts';
import type { VectorFile } from '../src/index.ts';

const VECTOR_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../test-vectors/qce1');
const load = (dir: string, profile: string): VectorFile => JSON.parse(readFileSync(join(dir, `${profile}.json`), 'utf8')) as VectorFile;

/** Both decoders on one vector's bytes, reduced to one comparable shape. */
const bothDecoders = (f: VectorFile, hexBytes: string) => {
  const bytes = fromHex(hexBytes);
  const chainId = fromHex(f.chainIdHex);
  const core = staticCheck(bytes, registryForProfile(f.profile), chainId);
  const b = decodeB(bytes, { chainId, suites: new Map(f.suites.map((s) => [s.id, { policyLen: s.policyLen, sigPackageLen: s.sigPackageLen }])) });
  return {
    core: core.ok
      ? { ok: true as const, fields: fieldsOfDecoded(core.tx) }
      : { ok: false as const, code: core.code, step: core.step },
    b: b.ok ? { ok: true as const, fields: b.fields } : { ok: false as const, code: b.code, step: b.step },
  };
};

test('every vector gives the same result in core and qce-b', () => {
  const failingCodes = new Set<string>();
  const validTypes = new Set<string>();
  for (const profile of PROFILES) {
    const f = load(VECTOR_DIR, profile);
    assert.equal(f.profile, profile);
    assert.ok(f.vectors.length >= 30, `${profile} has ${f.vectors.length} vectors`);
    assert.equal(new Set(f.vectors.map((v) => v.name)).size, f.vectors.length, 'vector names are unique');
    for (const v of f.vectors) {
      assert.equal(v.profile, profile);
      const r = bothDecoders(f, v.hex);
      assert.deepEqual(r.core, r.b, `${profile}/${v.name}: core and qce-b differ`);
      if (v.expect.ok) {
        assert.deepEqual(r.core, { ok: true, fields: v.expect.fields }, `${profile}/${v.name}`);
        validTypes.add(v.expect.fields.typeName);
      } else {
        assert.deepEqual(r.core, { ok: false, code: v.expect.code, step: v.expect.step }, `${profile}/${v.name}`);
        failingCodes.add(v.expect.code);
      }
    }
  }
  assert.deepEqual([...validTypes].sort(), [
    'POLICY_ROTATE',
    'TRANSFER',
    'TRANSFER_BATCH',
    'VALIDATOR_BOND',
    'VALIDATOR_CREATE',
    'VALIDATOR_ROTATE_KEY',
    'VALIDATOR_UNBOND',
  ]);
  assert.deepEqual([...failingCodes].sort(), ['E_CHAIN', 'E_DECODE', 'E_SIZE', 'E_TYPE']);
});

test('non-canonical encodings are rejected by both', () => {
  const f = load(VECTOR_DIR, 'devnet');
  const good = fromHex(f.vectors.find((v) => v.name === 'transfer')!.hex);
  const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const cases: Record<string, Uint8Array> = {
    extra: Uint8Array.from([...good, 0]),
    missing: good.slice(0, good.length - 1),
    bodyLenLarger: Uint8Array.from(good, (x, i) => (i === 191 ? 65 : x)),
    bodyLenSmaller: Uint8Array.from(good, (x, i) => (i === 191 ? 63 : x)),
    reveal2: Uint8Array.from(good, (x, i) => (i === good.length - 1 ? 2 : x)),
  };
  for (const [name, b] of Object.entries(cases)) {
    const r = bothDecoders(f, toHex(b));
    assert.deepEqual(r.core, { ok: false, code: 'E_DECODE', step: 2 }, `${name} (core)`);
    assert.deepEqual(r.b, { ok: false, code: 'E_DECODE', step: 2 }, `${name} (qce-b)`);
  }
});

test('T2 vector is E_DECODE in the testnet profile in both decoders', () => {
  const dev = load(VECTOR_DIR, 'devnet');
  const test = load(VECTOR_DIR, 'testnet');
  const devVec = dev.vectors.find((v) => v.name === 'transfer-suite-t2')!;
  const testVec = test.vectors.find((v) => v.name === 'transfer-suite-t2')!;
  assert.equal(devVec.expect.ok, true);
  assert.deepEqual(testVec.expect, { ok: false, code: 'E_DECODE', step: 2 });
  const r = bothDecoders(test, testVec.hex);
  assert.deepEqual(r.core, { ok: false, code: 'E_DECODE', step: 2 });
  assert.deepEqual(r.b, { ok: false, code: 'E_DECODE', step: 2 });
  assert.ok(dev.suites.some((s) => s.id === 0xf002));
  assert.ok(!test.suites.some((s) => s.id === 0xf002));
});

test('qce-b addresses equal core addresses', () => {
  for (const hrp of ['tqc', 'qc'] as const) {
    for (const seed of [0, 1, 0x5a, 0xff]) {
      const id = Uint8Array.from({ length: 48 }, (_, i) => (i * 7 + seed) & 0xff);
      assert.equal(encodeAddressB(hrp, id), encodeAddress(hrp, id));
    }
  }
});

test('checkVectors accepts the committed files and writes nothing', async () => {
  const before = readdirSync(VECTOR_DIR).map((n) => [n, readFileSync(join(VECTOR_DIR, n), 'utf8')]);
  const r = await checkVectors(VECTOR_DIR);
  assert.deepEqual(r, { ok: true, failures: [] });
  const after = readdirSync(VECTOR_DIR).map((n) => [n, readFileSync(join(VECTOR_DIR, n), 'utf8')]);
  assert.deepEqual(after, before);
});

test('checkVectors fails when one byte of a vector file changes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'qc-vectors-'));
  try {
    cpSync(VECTOR_DIR, tmp, { recursive: true });
    const path = join(tmp, 'devnet.json');
    const text = readFileSync(path, 'utf8');
    // Change one hex digit inside the 'transfer' vector (its sequence field, wire byte 163).
    const v = load(tmp, 'devnet').vectors.find((x) => x.name === 'transfer')!;
    const at = text.indexOf(v.hex) + 2 * 163;
    const digit = text[at]!;
    writeFileSync(path, text.slice(0, at) + (digit === '0' ? '1' : '0') + text.slice(at + 1));
    const r = await checkVectors(tmp);
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((m) => m.includes('transfer')), r.failures.join('\n'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkVectors requires unique baseline cases in both profiles and allows additional cases', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'qc-vectors-coverage-'));
  try {
    const fixtures = PROFILES.map((profile) => load(VECTOR_DIR, profile));
    for (const fixture of fixtures) {
      const path = join(tmp, `${fixture.profile}.json`);
      const transfer = fixture.vectors.find((v) => v.name === 'transfer')!;
      const vectors = fixture.vectors.filter((v) => v.name !== 'decode-empty-input');
      vectors.push({ ...transfer, name: 'additional-transfer' }, transfer);
      writeFileSync(path, JSON.stringify({ ...fixture, vectors }));
    }
    assert.deepEqual(await checkVectors(tmp), {
      ok: false,
      failures: PROFILES.flatMap((profile) => [
        `${profile}/transfer: duplicate vector name`,
        `${profile}/decode-empty-input: required vector is missing`,
      ]),
    });
    for (const fixture of fixtures) {
      const path = join(tmp, `${fixture.profile}.json`);
      const transfer = fixture.vectors.find((v) => v.name === 'transfer')!;
      const vectors = [...fixture.vectors, { ...transfer, name: 'additional-transfer' }];
      writeFileSync(path, JSON.stringify({ ...fixture, vectors }));
    }
    assert.deepEqual(await checkVectors(tmp), { ok: true, failures: [] });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('vectors gen writes files that vectors check accepts (real signatures)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'qc-vectors-gen-'));
  try {
    await writeVectorFiles(tmp);
    assert.deepEqual(readdirSync(tmp).sort(), ['devnet.json', 'testnet.json']);
    assert.ok(readFileSync(join(tmp, 'devnet.json'), 'utf8').endsWith('}\n'));
    assert.deepEqual(await checkVectors(tmp), { ok: true, failures: [] });
    for (const profile of PROFILES) assert.ok(load(tmp, profile).vectors.length >= 30);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
