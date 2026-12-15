import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bech32mEncode, confirmationView, decodeB, encodeAddressB } from '../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
const VECTOR_DIR = join(ROOT, 'test-vectors/qce1');

interface FileShape {
  profile: string;
  chainIdHex: string;
  suites: { id: number; policyLen: number; sigPackageLen: number }[];
  vectors: { name: string; hex: string; expect: Record<string, unknown> }[];
}
const load = (profile: string): FileShape => JSON.parse(readFileSync(join(VECTOR_DIR, `${profile}.json`), 'utf8')) as FileShape;
const bytesOf = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, 'hex'));
const suitesOf = (f: FileShape) => new Map(f.suites.map((s) => [s.id, { policyLen: s.policyLen, sigPackageLen: s.sigPackageLen }]));
const find = (f: FileShape, name: string) => {
  const v = f.vectors.find((x) => x.name === name);
  assert.ok(v, `vector ${name} is missing`);
  return v;
};

test('qce-b decodes every committed vector to its expected result', () => {
  for (const profile of ['devnet', 'testnet']) {
    const f = load(profile);
    const suites = suitesOf(f);
    const chainId = bytesOf(f.chainIdHex);
    for (const v of f.vectors) {
      const r = decodeB(bytesOf(v.hex), { chainId, suites });
      if (v.expect['ok'] === true) {
        assert.ok(r.ok, `${profile}/${v.name}`);
        if (r.ok) {
          assert.equal(r.fields.txIdHex, v.expect['txId'], `${profile}/${v.name} tx_id`);
          assert.deepEqual(r.fields, v.expect['fields'], `${profile}/${v.name} fields`);
        }
      } else {
        assert.deepEqual(r.ok ? { ok: true } : { ok: false, code: r.code, step: r.step }, v.expect, `${profile}/${v.name}`);
      }
    }
  }
});

test('non-canonical encodings are rejected by qce-b', () => {
  const f = load('devnet');
  const suites = suitesOf(f);
  const chainId = bytesOf(f.chainIdHex);
  const good = bytesOf(find(f, 'transfer').hex);
  const decode = (b: Uint8Array) => decodeB(b, { chainId, suites });
  assert.equal(decode(good).ok, true);
  const bad: Record<string, Uint8Array> = {
    extra: Uint8Array.from([...good, 0]),
    missing: good.slice(0, good.length - 1),
    longBodyLen: (() => {
      const b = good.slice();
      b[191] = 65;
      return b;
    })(),
    shortBodyLen: (() => {
      const b = good.slice();
      b[191] = 63;
      return b;
    })(),
    reveal2: (() => {
      const b = good.slice();
      b[good.length - 1] = 2;
      return b;
    })(),
  };
  for (const [name, b] of Object.entries(bad)) {
    const r = decode(b);
    assert.deepEqual(r.ok ? { ok: true } : { code: r.code, step: r.step }, { code: 'E_DECODE', step: 2 }, name);
  }
});

test('decodeB without a chain id skips only the chain comparison', () => {
  const f = load('devnet');
  const suites = suitesOf(f);
  const wrongChain = bytesOf(find(f, 'transfer').hex);
  wrongChain[6] ^= 0xff;
  assert.equal(decodeB(wrongChain, { suites }).ok, true);
  assert.deepEqual(decodeB(wrongChain, { suites, chainId: bytesOf(f.chainIdHex) }), { ok: false, code: 'E_CHAIN', step: 3 });
  const badMagic = bytesOf(find(f, 'transfer').hex);
  badMagic[0] = 0;
  assert.deepEqual(decodeB(badMagic, { suites }), { ok: false, code: 'E_CHAIN', step: 3 });
});

test('qce-b bech32m matches the BIP-350 vector and the address layout', () => {
  const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const words = 'l7aum6echk45nj3s0wdvt2fg8x9yrzpq'.split('').map((c) => charset.indexOf(c));
  assert.equal(bech32mEncode('abcdef', words), 'abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx');
  assert.equal(bech32mEncode('a', []), 'a1lqfn3a');
  // BIP-350 HRP rules, as the core encoder applies them: the two encoders must not diverge.
  assert.equal(bech32mEncode('!~', []).slice(0, 3), '!~1');
  for (const hrp of ['', ' ', '\x7f', 'ş', 'q\u{1f600}', 'Qc', 'a'.repeat(84)]) {
    assert.throws(() => bech32mEncode(hrp, []), RangeError, JSON.stringify(hrp));
  }
  assert.equal(bech32mEncode('a'.repeat(83), []).length, 90);
  const addr = encodeAddressB('tqc', new Uint8Array(48).fill(7));
  assert.equal(addr.length, 87);
  assert.ok(addr.startsWith('tqc1'));
  assert.equal(encodeAddressB('qc', new Uint8Array(48).fill(7)).length, 86);
});

const network = (f: FileShape, name = 'devnet', hrp = 'tqc') => ({ chainIdHex: f.chainIdHex, name, hrp });

test('confirmation view reads fields from M bytes', () => {
  const f = load('devnet');
  const wire = bytesOf(find(f, 'transfer').hex);
  const m = wire.slice(0, 192 + 64); // M only, no witness
  const view = confirmationView(m, network(f));
  assert.ok(!('error' in view), JSON.stringify(view));
  if ('error' in view) return;
  const expected = find(f, 'transfer').expect['fields'] as Record<string, unknown>;
  const body = expected['body'] as Record<string, string>;
  assert.equal(view.network, 'devnet');
  assert.equal(view.typeName, 'TRANSFER');
  assert.equal(view.accountIdHex, expected['accountIdHex']);
  assert.equal(view.sequence, expected['sequence']);
  assert.equal(view.txIdHex, expected['txIdHex']);
  assert.equal(view.amount, body['amount']);
  assert.equal(view.maxFee, expected['maxFee']);
  assert.equal(view.expiryHeight, expected['expiryHeight']);
  assert.equal(view.recipient, encodeAddressB('tqc', bytesOf(body['recipient']!)));
  const txId = expected['txIdHex'] as string;
  assert.equal(view.digest, [0, 4, 8, 12].map((i) => txId.slice(i, i + 4)).join(' '));
  assert.match(view.digest, /^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
  // The whole wire encoding gives the same view.
  assert.deepEqual(confirmationView(wire, network(f)), view);
});

test('confirmation uses the independent body layout for all known types', () => {
  const f = load('devnet');
  const net = { ...network(f), suites: suitesOf(f) };
  for (const name of ['transfer', 'policy-rotate', 'validator-create', 'validator-bond', 'validator-unbond', 'validator-rotate-key']) {
    const vector = find(f, name);
    const wire = bytesOf(vector.hex);
    const bodyLen = new DataView(wire.buffer).getUint32(188);
    const m = wire.subarray(0, 192 + bodyLen);
    const decoded = decodeB(wire, { suites: net.suites });
    assert.ok(decoded.ok, name);
    const view = confirmationView(m, net);
    assert.ok(!('error' in view), name);
    assert.equal(view.typeName, decoded.fields.typeName, name);
    assert.equal(view.amount, decoded.fields.body.amount ?? decoded.fields.body.selfBond, name);
    assert.equal(view.recipient, decoded.fields.body.recipient === undefined ? undefined : encodeAddressB(net.hrp, bytesOf(decoded.fields.body.recipient)), name);

    // An incomplete body always fails before checking the network, as in the independent decoder.
    const headerOnly = m.slice(0, 192);
    new DataView(headerOnly.buffer).setUint32(188, 0);
    assert.deepEqual(confirmationView(headerOnly, { ...net, chainIdHex: '00'.repeat(48) }), { error: 'E_DECODE' }, name);
  }
});

test('confirmation view refuses another network', () => {
  const f = load('devnet');
  const wire = bytesOf(find(f, 'transfer').hex);
  const other = load('testnet');
  assert.deepEqual(confirmationView(wire, network(other, 'testnet', 'tqc')), { error: 'WRONG_NETWORK' });
  assert.deepEqual(confirmationView(wire.slice(0, 100), network(f)), { error: 'E_DECODE' });
  const badMagic = wire.slice();
  badMagic[0] = 0;
  assert.deepEqual(confirmationView(badMagic, network(f)), { error: 'E_CHAIN' });
});

test('batch confirmation displays every signed output and distinguishes structure from payment rules', () => {
  const f = load('testnet');
  const net = network(f, 'testnet');
  const opts = { suites: suitesOf(f), chainId: bytesOf(f.chainIdHex) };
  const wire = bytesOf(find(f, 'transfer-batch-reveal').hex);
  const unsigned = wire.subarray(0, 192 + 2 + 2 * 64);
  const view = confirmationView(unsigned, net);
  assert.ok(!('error' in view));
  assert.deepEqual(confirmationView(wire, net), view);
  assert.equal(view.typeName, 'TRANSFER_BATCH');
  assert.equal(view.total, '3000000');
  assert.deepEqual(view.outputs, [1, 2].map(n => ({
    recipient: encodeAddressB('tqc', new Uint8Array(48).fill(n)), amount: String(n * 1_000_000),
  })));
  const invalid = (edit: (copy: Uint8Array) => void) => { const copy = wire.slice(); edit(copy); return copy; };
  for (const bad of [
    invalid(b => { b[193] = 1; }),
    invalid(b => { b[193] = 3; }),
    invalid(b => { b[193] = 33; }),
    invalid(b => b.fill(1, 258, 306)),
    invalid(b => b.fill(3, 194, 242)),
  ]) {
    assert.deepEqual(decodeB(bad, opts), { ok: false, code: 'E_DECODE', step: 2 });
    assert.deepEqual(confirmationView(bad, net), { error: 'E_DECODE' });
  }
  const oversized = new Uint8Array(24577);
  oversized.set(wire);
  assert.deepEqual(decodeB(oversized, opts), { ok: false, code: 'E_SIZE', step: 1 });
  for (const bad of [invalid(b => b.fill(0, 242, 258)), invalid(b => b.fill(1, 56, 104))]) {
    assert.equal(decodeB(bad, opts).ok, true);
    assert.deepEqual(confirmationView(bad, net), { error: 'E_BODY' });
  }
  assert.deepEqual(confirmationView(invalid(b => b.fill(255, 306, 322)), net), { error: 'E_OVERFLOW' });
});

const sourceFiles = (dir: string): string[] => {
  let out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out; // a package that does not exist yet
  }
  for (const n of names) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out = out.concat(sourceFiles(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
};

test('qce-b does not import core', () => {
  const files = sourceFiles(join(ROOT, 'packages/qce-b/src'));
  assert.ok(files.length >= 4);
  for (const p of files) {
    const text = readFileSync(p, 'utf8');
    assert.ok(!text.includes('@qubitcent/core'), `${p} names @qubitcent/core`);
    assert.ok(!/from\s+['"][^'"]*\/core\//.test(text), `${p} imports from a core path`);
    assert.ok(!/from\s+['"]\.\.\/\.\.\//.test(text), `${p} imports outside its package`);
  }
});

test('browser-safe packages do not import node: modules', () => {
  const dirs = ['packages/core/src', 'packages/qce-b/src', 'packages/wallet/src'];
  let scanned = 0;
  for (const d of dirs) {
    for (const p of sourceFiles(join(ROOT, d))) {
      if (p.replaceAll('\\', '/').endsWith('packages/core/src/crypto/openssl.ts')) continue;
      scanned++;
      const text = readFileSync(p, 'utf8');
      assert.ok(!/['"]node:/.test(text), `${p} imports a node: module`);
      assert.ok(!/from\s+['"](fs|path|crypto|os|buffer)['"]/.test(text), `${p} imports a Node built-in`);
    }
  }
  assert.ok(scanned > 10);
});
