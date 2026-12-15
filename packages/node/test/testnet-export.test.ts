import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  BLOCK_ID_FLAG, CTX, DEFAULT_PARAMS, TX_TYPE, QC_SUITE_1, VOTE_TYPE, ValidatorSet, accountIdOf, chainIdOf,
  commitHash, consKeyOf, consSign, encodeBody, encodeM, encodePolicy, encodeTx, headerHash, hex, paramsToJson,
  policyHash, registryForProfile, resultsHash, suiteSign, txRoot, validatorAddress, voteSignBytes,
} from '@qubitcent/core';
import type { Block, Commit, Genesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { fixtureHeader1, getFixture, policyOf } from '../../core/test/fixtures.ts';
import { QubitcentApp, BlockStore, finalizeRequestOf, nodePaths } from '../src/index.ts';
import { writeObserverDay } from '../src/testnet-export.ts';
import { snapshotGeneration } from '../src/trust/snapshot-sync.ts';

test('independent archive export requires a closed UTC day and a verified signed successor', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qc-export-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = nodePaths(home);
  const dir = join(home, 'records');
  await mkdir(dir);
  const store = new BlockStore(paths.blocks);
  const day = '2026-06-02';
  const start = Date.parse(day + 'T00:00Z');
  const end = start + 86_400_000;
  const f = await getFixture();
  const signer = f.cons[0]!;
  const policy = policyOf(f.alice);
  const operatorPolicy = hex(encodePolicy(policy));
  const bond = 10n ** 14n;
  const genesis: Genesis = {
    chainName: 'archive-example', networkProfile: 'testnet', addressHrp: 'tqc',
    genesisTimeMs: start, params: paramsToJson(DEFAULT_PARAMS),
    genesisSupply: String(2n * bond), reserve: '0',
    accounts: [{ policy: operatorPolicy, balance: String(bond) }],
    validators: [{ operatorPolicy, consKey: hex(consKeyOf(signer)), selfBond: String(bond) }],
  };
  await writeFile(paths.genesis, JSON.stringify(genesis));
  const chainId = chainIdOf(genesis);
  const plan = { validators: [hex(validatorAddress(consKeyOf(signer)))], chainId: hex(chainId), operators: ['one', 'two'], dates: [day], planSha256: 'f'.repeat(64) };
  const run = (operator = 'one', now = end + 5000) => writeObserverDay(home, dir, day, operator, plan, now);
  await assert.rejects(run('unknown'), /observer/);
  await assert.rejects(run('one', end - 1), /closed/);
  await assert.rejects(run(), /archive/);
  const backend = createOpensslBackend();
  const app = new QubitcentApp({ genesis, registry: registryForProfile('testnet'), backend, strict: true });
  const initial = await app.initChain();
  const m = encodeM({
    accountId: accountIdOf(chainId, policy), chainId, sequence: 0n, policyEpoch: 0, policyHash: policyHash(policy),
    maxFee: 5_000_000n, expiryHeight: 100n, txType: TX_TYPE.TRANSFER,
  }, encodeBody({ type: 'TRANSFER', recipient: accountIdOf(chainId, policyOf(f.bob)), amount: 5n }));
  const tx = encodeTx(m, { ...await suiteSign(backend, QC_SUITE_1, f.alice, m, CTX.tx), suiteId: QC_SUITE_1.id, reveal: policy });
  let vals = new ValidatorSet(initial.validators.map(v => ({ ...v, address: validatorAddress(v.consKey), priority: 0n })));
  let id = '';
  for (const i of [1, 2]) {
    const prev = i === 1 ? null : await store.load(1n);
    const nextValidators = vals.advance(1);
    const txs = i === 1 ? [tx] : [];
    const block: Block = {
      header: {
        ...fixtureHeader1(chainId), height: BigInt(i), timeMs: BigInt(i === 1 ? start : end),
        validatorsHash: vals.hash(), nextValidatorsHash: nextValidators.hash(), proposerAddress: vals.proposer().address,
        lastBlockId: prev ? headerHash(prev.block.header) : new Uint8Array(32), lastCommitHash: commitHash(prev?.commit ?? null),
        dataHash: txRoot(txs), appHash: app.info().lastAppHash, lastResultsHash: resultsHash(prev?.results ?? []),
      },
      txs, evidence: [], lastCommit: prev?.commit ?? null,
    };
    const vote = { height: BigInt(i), round: 0, blockId: headerHash(block.header) };
    const timestampMs = BigInt(end + i - 1);
    const msg = voteSignBytes(chainId, { ...vote, timestampMs, type: VOTE_TYPE.PRECOMMIT });
    const commit: Commit = { ...vote, signatures: [{
      flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: vals.validators[0]!.address, timestampMs,
      signature: await consSign(backend, signer, msg, CTX.cons),
    }] };
    const out = await app.finalizeBlock(finalizeRequestOf(block, prev?.validators ?? null));
    await app.commit();
    await store.save({ block, commit, validators: vals, nextValidators, results: out.txResults,
      events: out.events, validatorUpdates: out.validatorUpdates });
    vals = nextValidators;
    if (i === 1) {
      id = hex(out.txResults[0]!.txId);
      await assert.rejects(run(), /successor/);
      assert.deepEqual(await readdir(dir), []);
    }
  }
  await assert.rejects(writeObserverDay(home, dir, day, 'one', { ...plan, validators: ['0'.repeat(96)] }, end + 5000), /membership/);
  assert.deepEqual(await readdir(dir), []);
  const row = await run();
  assert.equal(row.heights, 1);
  assert.equal(row.transactions, 1);
  const evidence = await readFile(join(dir, row.name));
  assert.equal(createHash('sha256').update(evidence).digest('hex'), row.sha256);
  const [head, body] = evidence.toString().trim().split('\n').map(line => JSON.parse(line));
  assert.equal(head.previousTimeMs, null);
  assert.equal(head.successorTimeMs, end);
  assert.deepEqual(body.txIds, [id]);
  assert.equal(body.successorHash, hex(headerHash((await store.load(2n))!.block.header)));
  await assert.rejects(run(), { code: 'EEXIST' });
  // Rewrite the archive with one changed result; record checksums stay valid, so only replay can notice.
  const entries = [];
  for (let h = 1n; h <= store.height(); h++) entries.push((await store.load(h))!);
  await rm(paths.blocks, { recursive: true });
  const altered = new BlockStore(paths.blocks);
  for (const e of entries) {
    await altered.save(e.block.header.height === 1n ? { ...e, results: e.results.map((r, i) => (i === 0 ? { ...r, fee: 0n } : r)) } : e);
  }
  await assert.rejects(run('two'), /replayed results/);
  assert.deepEqual(await readdir(dir), [row.name]);

  // A recovered observer retains its verified prefix in the activated generation.
  const data = dirname(paths.state);
  const generation = await snapshotGeneration(data, chainId);
  await mkdir(generation.paths.state);
  const recovered = new BlockStore(generation.paths.blocks);
  for (const entry of entries) await recovered.save(entry);
  await generation.publish();
  const fresh = join(home, 'after-sync');
  await mkdir(fresh);
  const again = () => writeObserverDay(home, fresh, day, 'one', plan, end + 5000);
  await assert.rejects(again(), /both the original and the activated/);
  await rename(paths.blocks, join(home, 'old-blocks'));
  await mkdir(paths.state, { recursive: true });
  await writeFile(join(paths.state, 'state.json'), '{}');
  await assert.rejects(again(), /both the original and the activated/);
  await rm(join(paths.state, 'state.json'));
  assert.deepEqual(await readdir(fresh), []);
  assert.deepEqual(await again(), row);
  assert.deepEqual(await readFile(join(fresh, row.name)), evidence);
  assert.ok(!(await readdir(data)).includes('blocks'), 'export must not create a second store');
  await writeFile(join(data, 'active-snapshot.json'), '{}');
  await assert.rejects(again(), /snapshot activation marker/);
});
