import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import {
  chainIdOf, consSign, CTX, decodeBlock, decodeTx, encodeAddress, encodeBlock, fromHex, hex, LightClientError, paramsFromJson, parseGenesis, policyEquals,
  QC_SUITE_1, registryForProfile, verifyAccountProof,
} from '@qubitcent/core';
import type { AccountProof } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { buildTx, confirmAndBroadcast, NodeClient, prepareBatchTransfer, restoreWallet, reviewTransfer, signTx, transferFeeBounds, walletPolicy } from '../src/index.ts';
import { pinWalletNetwork, verifyWalletAccount, verifyWalletReceipt } from '../src/finality.ts';
import type { WalletVerificationOptions } from '../src/finality.ts';

/** Calibrate only the generated test devnet, so slow signing on hosted CI does not force extra rounds. */
export async function configureDevnetConsensusForTest(dir: string): Promise<void> {
  const backend = createOpensslBackend();
  const [partA, partB] = await Promise.all(['a', 'b'].map((part) => readFile(join(dir, 'wallets', `faucet-${part}.json`), 'utf8')));
  const { keys } = await restoreWallet(partA!, partB!, backend);
  const message = new Uint8Array(64).fill(0x5a);
  await consSign(backend, keys, message, CTX.cons); // warm up OpenSSL before measuring
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    await consSign(backend, keys, message, CTX.cons);
    samples.push(performance.now() - started);
  }
  const signMs = Math.max(250, Math.ceil(Math.max(...samples)));
  const half = Math.ceil(signMs / 2);
  const engine = {
    proposeMs: 4 * signMs,
    proposeDeltaMs: half,
    prevoteMs: 2 * signMs,
    prevoteDeltaMs: half,
    precommitMs: 2 * signMs,
    precommitDeltaMs: half,
    commitMs: 2 * signMs,
    createEmptyBlocks: false,
    emptyBlockIntervalMs: 60_000,
  };
  for (let i = 0; i < 4; i++) {
    const path = join(dir, `node-${i}`, 'config.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, `${JSON.stringify({ ...config, engine }, null, 2)}\n`);
  }
  console.log(`devnet test engine: consSign max ${signMs}ms; propose ${engine.proposeMs}ms, vote/precommit/commit ${engine.prevoteMs}ms`);
}

async function devnetSession(dir: string, basePort: number) {
  const primary = 'http://127.0.0.1:' + (basePort + 1);
  const witness = 'http://127.0.0.1:' + (basePort + 11);
  const nodeRpcs = [1, 11, 21, 31].map((offset) => new NodeClient(`http://127.0.0.1:${basePort + offset}`));
  const backend = createOpensslBackend();
  const genesis = parseGenesis(await readFile(join(dir, 'node-0', 'genesis.json'), 'utf8'));
  const pinned = await fetch(primary + '/trust-root/1').then((r) => r.json());
  const pin = { primary, witness, rootHeight: 1n, chainIdHex: hex(chainIdOf(genesis)), rootHashHex: pinned.headerHashHex, backend };
  const options = await pinWalletNetwork(pin);
  const [partA, partB] = await Promise.all(['a', 'b'].map((part) => readFile(join(dir, 'wallets', 'faucet-' + part + '.json'), 'utf8')));
  const { keys, accountId } = await restoreWallet(partA!, partB!, backend);
  return { primary, nodeRpcs, backend, genesis, pin, options, keys, accountId };
}

async function submitEverywhere(nodeRpcs: NodeClient[], tx: Uint8Array, localId: string) {
  // Seed every local mempool: whichever validator is proposer at the next height has the tx.
  // A node that receives the gossip before its direct POST can legitimately answer duplicate.
  const responses = await Promise.allSettled(nodeRpcs.map((node) => node.submit(tx)));
  const accepted = responses.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  assert.ok(accepted.length > 0, `no devnet RPC accepted the locally signed transaction: ${responses.map((r) => r.status === 'rejected' ? String(r.reason) : String(r.value.code)).join('; ')}`);
  for (const response of accepted) assert.equal(response.txIdHex, localId, 'each successful RPC response names the locally signed transaction');
  return accepted[0]!;
}

// A 3/4 commit can record a missed vote in H+1. The account RPC serves the newest state,
// which in that case still needs H+2. Only retry an unavailable header or a lagging witness.
async function certifiedAccount(options: WalletVerificationOptions, accountId: Uint8Array, deadline: number) {
  const pair = [new NodeClient(options.primary), new NodeClient(options.witness)];
  for (;;) {
    try {
      return await verifyWalletAccount({
        ...options, accountId,
        waitForSuccessor: async (height) => {
          // Keep the original proof while waiting. A permanently absent signer changes the
          // state again at every height, so reacquiring the latest proof can never catch up.
          while (performance.now() < deadline) {
            const statuses = await Promise.all(pair.map(node => node.status()));
            if (statuses.every(s => BigInt(s.height) >= height)) return;
            await sleep(500);
          }
          assert.fail('the account proof successor did not arrive by the devnet deadline');
        },
      });
    } catch (error) {
      const pending = error instanceof LightClientError && (error.code === 'NO_WITNESS_RESPONSE' ||
        (error.code === 'PROVIDER' && /\/light\/\d+ \(404\)$/.test(error.message)));
      if (!pending || performance.now() >= deadline) throw error;
      await sleep(500);
    }
  }
}

async function waitForSuccessor(nodeRpcs: NodeClient[], localId: string, deadline: number, required: 2 | 4) {
  const proofRpcs = nodeRpcs.slice(0, required);
  let ready = false;
  let lastObservation = 'no transaction location observed';
  while (performance.now() < deadline) {
    const [locationResult, statusResults] = await Promise.all([
      nodeRpcs[0]!.tx(localId).then((value) => ({ value }), (error: unknown) => ({ error: String(error) })),
      Promise.allSettled(proofRpcs.map(node => node.status())),
    ]);
    const statuses = statusResults.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    const location = 'value' in locationResult ? locationResult.value : null;
    lastObservation = JSON.stringify({ tx: location ?? locationResult, rpcHeights: statuses.map((s) => s.height) });
    if (location !== null && typeof location.height === 'string' && statuses.length === proofRpcs.length) {
      const height = BigInt(location.height);
      if (statuses.every((s) => BigInt(s.height) > height)) { ready = true; break; }
    }
    await sleep(500);
  }
  if (!ready) {
    const diagnostic = await Promise.all(nodeRpcs.map(async (node, index) => {
      const [status, tx] = await Promise.allSettled([node.status(), node.tx(localId)]);
      return {
        node: index,
        status: status.status === 'fulfilled' ? status.value : String(status.reason),
        transaction: tx.status === 'fulfilled' ? tx.value : String(tx.reason),
      };
    }));
    assert.fail(`the transaction and its successor did not reach all ${proofRpcs.length} proof RPCs before the ${Math.max(0, Math.ceil(deadline - performance.now()))}ms deadline; last observation ${lastObservation}; nodes ${JSON.stringify(diagnostic)}`);
  }
}

/** Use the funded synthetic account and two separately running RPC nodes of the CLI integration test. */
export async function checkDevnetWallet(dir: string, basePort: number, deadline: number) {
  const { primary, nodeRpcs, backend, genesis, pin, options, keys, accountId } = await devnetSession(dir, basePort);
  await assert.rejects(pinWalletNetwork({ ...pin, rootHashHex: '00'.repeat(32) }), /checkpoints disagree/);
  const { batchTransfers: _devnetOnly, ...mainnetParams } = genesis.params;
  const mainnetProfile = { ...genesis, params: mainnetParams, networkProfile: 'mainnet' as const, addressHrp: 'qc' as const };
  await assert.rejects(pinWalletNetwork({
    ...pin, chainIdHex: hex(chainIdOf(mainnetProfile)), rootHashHex: undefined,
    fetchImpl: async (url) => {
      assert.ok(String(url).endsWith('/genesis'));
      return Response.json(mainnetProfile);
    },
  }), /independently obtained/);
  const before = await certifiedAccount(options, accountId, deadline);
  const recipient = new Uint8Array(48).fill(9);
  const recipientAddress = encodeAddress('tqc', recipient);
  const amount = 17n;
  const maxFee = 10_000_000n;
  const policy = walletPolicy(keys);
  const chainId = chainIdOf(genesis);
  const draft = { chainId, accountId, policy, epoch: 0, sequence: before.account.sequence, expiryHeight: 100n,
    maxFee, body: { type: 'TRANSFER' as const, recipient, amount } };
  const params = paramsFromJson(genesis.params);
  const expectedFee = transferFeeBounds(params, draft, true).newRecipient;
  assert.ok(expectedFee <= maxFee);
  const { m } = buildTx(draft);
  const review = reviewTransfer({ m, recipient: recipientAddress, amount, maxFee,
    network: { name: genesis.chainName, chainIdHex: hex(chainId), hrp: 'tqc' } });
  let localId = '';
  const payment = await confirmAndBroadcast({ review, confirmed: true, accountIdHex: hex(accountId),
    lock: { request: (_name, callback) => callback() },
    sign: async (message) => {
      const tx = await signTx(backend, keys, QC_SUITE_1, message, policy);
      localId = hex(decodeTx(tx, registryForProfile('devnet')).txId);
      return tx;
    },
    broadcast: (tx) => submitEverywhere(nodeRpcs, tx, localId),
  });
  assert.equal(payment.status, 'sent');
  if (payment.status !== 'sent') throw new Error('Payment was cancelled');
  assert.equal(payment.result.txIdHex, localId);
  await waitForSuccessor(nodeRpcs, localId, deadline, 2);
  const path = '/tx/' + localId;
  const withProof = path + '?prove=1';
  const requested: string[] = [];
  const receipt = await verifyWalletReceipt({ ...options, txHashHex: localId, fetchImpl: (url, init) => {
    requested.push(String(url));
    return fetch(url, init);
  } });
  assert.deepEqual(requested.filter(u => u.includes('/tx/') || u.includes('/block/')), [primary + withProof]);
  assert.ok(requested.includes(primary + '/light/' + (receipt.height + 1n)), 'the proof still needs the signed successor');
  assert.equal(receipt.txHashHex, localId);
  assert.equal(receipt.fee, expectedFee);
  assert.equal(receipt.weight * params.basePrice, expectedFee);
  const [after, sender] = await Promise.all([recipient, accountId].map(id => certifiedAccount(options, id, deadline)));
  assert.ok(after.height >= receipt.height && sender.height >= receipt.height);
  assert.equal(after.account.balance, amount);
  assert.equal(sender.account.balance, before.account.balance - amount - receipt.fee);
  assert.equal(sender.account.sequence, before.account.sequence + 1n);
  await assert.rejects(verifyWalletReceipt({ ...options, witness: primary, txHashHex: localId }), /distinct RPC/);
  // Older observers return 404 for unsupported queries. An ordinary full-block receipt must agree exactly.
  const legacyCalls: string[] = [];
  const legacy = await verifyWalletReceipt({ ...options, txHashHex: localId, fetchImpl: (url, init) => {
    legacyCalls.push(String(url));
    return String(url).endsWith(withProof) ? Promise.resolve(new Response(null, { status: 404 })) : fetch(url, init);
  } });
  assert.deepEqual(legacy, receipt);
  assert.deepEqual(legacyCalls.filter(u => u.includes('/tx/') || u.includes('/block/')),
    [primary + withProof, primary + path, primary + '/block/' + receipt.height]);
  // A supplied proof cannot be discarded in favor of a different response.
  const alteredProof: typeof fetch = async (url, init) => {
    assert.ok(!String(url).includes('/block/') && !String(url).endsWith(path));
    const response = await fetch(url, init);
    if (!String(url).endsWith(withProof)) return response;
    const data = await response.json();
    assert.equal(data.proof.version, 1);
    data.fee = (BigInt(data.fee) + 1n).toString();
    return Response.json(data);
  };
  await assert.rejects(verifyWalletReceipt({ ...options, txHashHex: localId, fetchImpl: alteredProof }), /Execution commitment/);
  const changedResult: typeof fetch = async (url, init) => {
    // Older full nodes ignore the query and return just the transaction location.
    if (String(url).endsWith(withProof)) return fetch(primary + path, init);
    const response = await fetch(url, init);
    if (!String(url).includes('/block/')) return response;
    const data = await response.json();
    data.results[0].fee = (BigInt(data.results[0].fee) + 1n).toString();
    return Response.json(data);
  };
  await assert.rejects(verifyWalletReceipt({ ...options, txHashHex: localId, fetchImpl: changedResult }), /Execution commitment/);

  // A legacy server answers without proofs. Each of its claims must still match the certified header.
  const legacyServer = (patch: { lookup?: (d: Record<string, unknown>) => unknown; block?: (d: Record<string, unknown>) => unknown }): typeof fetch =>
    async (url, init) => {
      const target = String(url);
      if (target.endsWith(withProof)) return new Response(null, { status: 404 });
      const response = await fetch(url, init);
      const edit = target.endsWith(path) ? patch.lookup : target.includes('/block/') ? patch.block : undefined;
      if (edit === undefined) return response;
      const data = await response.json() as Record<string, unknown>;
      const replaced = edit(data);
      return typeof replaced === 'string' ? new Response(replaced) : Response.json(data);
    };
  const refuse = (fetchImpl: typeof fetch, pattern: RegExp) =>
    assert.rejects(verifyWalletReceipt({ ...options, txHashHex: localId, fetchImpl }), pattern);
  await refuse(legacyServer({ lookup: (d) => { d.index = Number(d.index) + 1; } }), /absent from its claimed position/);
  await refuse(legacyServer({ lookup: (d) => { d.index = -1; } }), /Invalid transaction location/);
  await refuse(legacyServer({ lookup: (d) => { d.height = '0'; } }), /Invalid transaction location/);
  await refuse(legacyServer({ lookup: (d) => JSON.stringify({ ...d, padding: 'x'.repeat(130 * 1024) }) }), /byte budget/);
  await refuse(legacyServer({
    block: (d) => {
      const block = decodeBlock(fromHex(String(d.blockHex)));
      const tx = block.txs[0]!.slice();
      tx[tx.length - 1]! ^= 1;
      d.blockHex = hex(encodeBlock({ ...block, txs: [tx, ...block.txs.slice(1)] }));
    },
  }), /transaction commitment mismatch/);
  await refuse(legacyServer({ block: (d) => { d.results = []; } }), /Invalid transaction result list/);
}

/** Follows checkDevnetWallet. The faucet has revealed its policy and account 09…09 already owns 17. */
export async function checkDevnetBatch(dir: string, basePort: number, deadline: number): Promise<void> {
  const { nodeRpcs, backend, genesis, pin, options, keys, accountId } = await devnetSession(dir, basePort);
  const params = paramsFromJson(genesis.params);
  const before = await certifiedAccount(options, accountId, deadline);
  const policy = walletPolicy(keys);
  assert.ok(before.account.policy && policyEquals(before.account.policy, policy));
  const recipients = Array.from({ length: 32 }, (_, i) => {
    const id = new Uint8Array(48).fill(i + 1);
    return { id, recipient: encodeAddress('tqc', id), amount: BigInt(i + 1) };
  });
  const review = prepareBatchTransfer(params, {
    genesis, chainId: chainIdOf(genesis), network: { name: genesis.chainName, hrp: 'tqc', chainIdHex: pin.chainIdHex },
    accountId, policy, epoch: before.account.policyEpoch, sequence: before.account.sequence,
    expiryHeight: before.height + 100n, maxFee: 20_000_000n, revealPolicy: false,
    outputs: recipients.toReversed().map(({ recipient, amount }) => ({ recipient, amount })),
  });
  assert.deepEqual(review.outputs, recipients.map(({ recipient, amount }) => ({ recipient, amount })));
  assert.equal(review.total, 528n);
  const expectedFee = review.fees.existing + 31n * params.wNew * params.basePrice;
  assert.ok(expectedFee <= review.maxFee);
  const payment = await confirmAndBroadcast({
    review, confirmed: true, accountIdHex: hex(accountId), lock: { request: (_name, callback) => callback() },
    recheck: async () => {
      const { account, height } = await certifiedAccount(options, accountId, deadline);
      assert.ok(height < review.expiryHeight && account.balance >= review.total + review.maxFee);
      assert.equal(account.sequence, review.sequence);
      assert.equal(account.policyEpoch, before.account.policyEpoch);
      assert.ok(account.policy && policyEquals(account.policy, policy));
    },
    sign: (m) => signTx(backend, keys, QC_SUITE_1, m, null),
    broadcast: (tx) => {
      assert.equal(tx.length, 21_778);
      return submitEverywhere(nodeRpcs, tx, review.txIdHex);
    },
  });
  assert.equal(payment.status, 'sent');
  await waitForSuccessor(nodeRpcs, review.txIdHex, deadline, 4);
  const otherPair = await pinWalletNetwork({ ...pin, primary: nodeRpcs[2]!.baseUrl, witness: nodeRpcs[3]!.baseUrl });
  const [receipt, otherReceipt] = await Promise.all([options, otherPair].map(pair =>
    verifyWalletReceipt({ ...pair, txHashHex: review.txIdHex, fetchImpl: (url, init) => {
      assert.ok(!String(url).includes('/block/'), 'batch receipt should use both compact paths');
      return fetch(url, init);
    } })));
  assert.deepEqual(otherReceipt, receipt);
  assert.equal(receipt.fee, expectedFee);
  assert.equal(receipt.weight * params.basePrice, expectedFee);

  // Reuse the H+1 authenticated root across all account proofs, with at most one read per RPC in flight.
  const postState = fromHex(receipt.blockPostStateHashHex);
  const registry = registryForProfile(genesis.networkProfile);
  const checks = [
    ...recipients.map(({ id, amount }) => ({ id, balance: amount + (amount === 9n ? 17n : 0n), sequence: 0n })),
    { id: accountId, balance: before.account.balance - review.total - expectedFee, sequence: before.account.sequence + 1n },
  ];
  for (let i = 0; i < checks.length; i += nodeRpcs.length) {
    await Promise.all(checks.slice(i, i + nodeRpcs.length).map(async ({ id, balance, sequence }, j) => {
      const lookup = await nodeRpcs[j]!.account(encodeAddress('tqc', id), true);
      let account = verifyAccountProof(postState, id, lookup.proof as AccountProof, registry);
      if (!account && BigInt(String(lookup.height)) > receipt.height) {
        const pair = j < 2 ? options : otherPair;
        const sources = j % 2 === 0 ? pair : { ...pair, primary: pair.witness, witness: pair.primary };
        const newer = await certifiedAccount(sources, id, deadline);
        assert.ok(newer.height >= receipt.height, 'the authenticated state cannot predate the payment');
        account = newer.account;
      }
      assert.ok(account, 'account proof must match a signed post-state at or after the payment');
      assert.equal(account.balance, balance);
      assert.equal(account.sequence, sequence);
    }));
  }
  console.log(`devnet batch H=${receipt.height}: four RPCs, verified H+1, 32 recipients, 21,778 bytes, fee ${receipt.fee}`);
}
