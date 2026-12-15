import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALGOS, encodeBody, encodeM, encodeTx, MAX_BATCH_OUTPUTS, QC_SUITE_1, TX_TYPE, type TransferOutput,
} from '@qubitcent/core';
import { batchSize } from '../src/lib/batch-size.ts';

// Measure actual QCE-1 encoding. Fixed-width fields need no signing keys.
function wire(outputs: TransferOutput[], sequence: bigint) {
  const { id: suiteId, algoA, algoB } = QC_SUITE_1;
  const body = outputs.length === 1
    ? { type: 'TRANSFER' as const, ...outputs[0]! }
    : { type: 'TRANSFER_BATCH' as const, outputs };
  const message = encodeM({
    accountId: new Uint8Array(48), chainId: new Uint8Array(48), txType: TX_TYPE[body.type],
    policyEpoch: 0, policyHash: new Uint8Array(48), sequence, expiryHeight: 100n, maxFee: 20_000_000n,
  }, encodeBody(body));
  return encodeTx(message, {
    suiteId, sigA: new Uint8Array(ALGOS[algoA].sigLen), sigB: new Uint8Array(ALGOS[algoB].sigLen),
    reveal: sequence === 0n
      ? { suiteId, pkA: new Uint8Array(ALGOS[algoA].pkLen), pkB: new Uint8Array(ALGOS[algoB].pkLen) }
      : null,
  }).length;
}

test('the payment comparison matches the encoder for every batch size and both policy states', () => {
  for (const firstSpend of [false, true]) {
    const start = firstSpend ? 0n : 1n;
    const outputs: TransferOutput[] = [];
    let singles = 0;
    for (let n = 1; n <= MAX_BATCH_OUTPUTS; n++) {
      const output = { recipient: new Uint8Array(48).fill(n), amount: BigInt(n) };
      outputs.push(output);
      singles += wire([output], start + BigInt(n - 1));
      if (n < 2) continue;
      const batch = wire(outputs, start);
      assert.deepEqual(batchSize(n, firstSpend), { singles, batch, saved: 100 * (singles - batch) / singles });
    }
  }
});

test('the payment comparison rejects unsupported recipient counts', () => {
  for (const n of [-1, 0, 1, 2.5, 33, Infinity, NaN]) assert.throws(() => batchSize(n, false), RangeError);
});

test('the published byte measurements and the static calculator agree with both wire formats', async () => {
  const { readFile } = await import('node:fs/promises');
  const report = JSON.parse(await readFile(new URL('../public/batch-cost.json', import.meta.url), 'utf8'));
  assert.equal(report.suite, 'QC-SUITE-1');
  assert.equal(report.verifiedPairs, report.changedMessageRejectedByBoth);
  assert.ok(report.verifiedPairs > 0);
  assert.ok(report.cases.some((row: { payments: number }) => row.payments === 32));
  for (const row of report.cases) {
    for (const first of [true, false]) {
      const measured = first ? row.firstSpendWireBytes : row.wireBytes;
      const result = batchSize(row.payments, first);
      assert.equal(measured.singles, result.singles);
      assert.equal(measured.batch, result.batch);
      assert.equal(measured.savedPercent, Number(result.saved.toFixed(3)));
    }
  }
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const { singles, batch, saved } = batchSize(32, false);
  assert.ok(html.includes('id="singles">' + singles.toLocaleString('en-US') + ' B'));
  assert.ok(html.includes('id="together">' + batch.toLocaleString('en-US') + ' B'));
  assert.ok(html.includes('id="saved">' + saved.toFixed(2) + '%'));
});

test('published storage and fee measurements match a fresh four-signer store', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFile } = await import('node:fs/promises');
  const root = new URL('../../../', import.meta.url);
  const published = JSON.parse(await readFile(new URL('apps/web/public/batch-cost.json', root), 'utf8'));
  const measured = JSON.parse(execFileSync(process.execPath, ['scripts/signature-cost.ts'], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  }));
  // Signatures vary in content but have fixed lengths. The script round-trips
  // compressed samples, whose sizes need not reproduce across fresh keys.
  const { signatureCompression: observed, ...fixed } = measured;
  const { signatureCompression: sample, ...expected } = published;
  assert.deepEqual(fixed, expected);
  assert.equal(observed.rawBytes, sample.rawBytes);
  assert.equal(observed.pairs, sample.pairs);
  const store = measured.blockStore;
  assert.equal(store.format, 'QCB3');
  assert.equal(store.membershipFilesPerStore, 1);
  for (const key of ['singles', 'batch']) {
    assert.equal(store.fileBytes[key], store.recordBytes[key] + store.membershipBytes[key]);
  }
  const doc = await readFile(new URL('docs/signature-efficiency.md', root), 'utf8');
  const { singles, batch, savedPercent } = store.fileBytes;
  assert.ok(doc.includes(`| ${singles.toLocaleString('en-US')} | ${batch.toLocaleString('en-US')} | ${savedPercent}% |`));
});
