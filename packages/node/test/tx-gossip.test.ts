import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTx, hex, registryForProfile } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { InMemoryNetwork, DEFAULT_MEMPOOL_CONFIG, Mempool, QubitcentApp, TxGossip } from '../src/index.ts';
import { GENESIS_TIME_MS, getAppFixture } from './app-fixture.ts';

const waitFor = async (predicate: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
};

test('local pending transactions are reoffered to an authenticated peer after reconnect', async () => {
  const f = await getAppFixture();
  const backend = createOpensslBackend();
  const network = new InMemoryNetwork();
  const ta = network.join('a');
  const tb = network.join('b');
  const appA = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  const appB = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  await Promise.all([appA.initChain(), appB.initChain()]);
  const a = new Mempool({ app: appA, config: DEFAULT_MEMPOOL_CONFIG });
  const b = new Mempool({ app: appB, config: DEFAULT_MEMPOOL_CONFIG });
  tb.onMessage((peer, message) => {
    if (message.t === 'TX') void b.add(message.tx, peer);
  });

  network.setDown('b', true);
  const gossip = new TxGossip(a, ta);
  try {
    assert.equal((await gossip.submit(f.tx.aliceSeq0)).code, 'OK');
    assert.equal(b.size().txs, 0, 'the disconnected peer did not receive the initial one-shot broadcast');
    network.setDown('b', false);
    await waitFor(() => b.size().txs === 1);
    assert.deepEqual(b.reap(1_000_000), [f.tx.aliceSeq0]);
  } finally {
    gossip.close();
    network.close();
  }
});

test('peer-originated transactions are not relayed by local transaction ingress', async () => {
  const f = await getAppFixture();
  const backend = createOpensslBackend();
  const network = new InMemoryNetwork();
  const ta = network.join('a');
  const tb = network.join('b');
  const tc = network.join('c');
  const apps = await Promise.all([0, 1, 2].map(async () => {
    const app = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
    await app.initChain();
    return app;
  }));
  const [a, b, c] = apps.map((app) => new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG }));
  const transports = [ta, tb, tc];
  const pools = [a!, b!, c!];
  network.setFilter((from, to, message) => from === 'a' && to === 'c' && message.t === 'TX' ? 'drop' : 'deliver');
  for (let i = 0; i < transports.length; i += 1) {
    transports[i]!.onMessage((peer, message) => {
      if (message.t === 'TX') void pools[i]!.add(message.tx, peer);
    });
  }
  const ingress = new TxGossip(a!, ta);
  try {
    await ingress.submit(f.tx.aliceSeq0);
    await waitFor(() => b!.size().txs === 1);
    assert.equal(b!.size().txs, 1);
    assert.equal(a!.size().txs, 1);
    assert.equal(c!.size().txs, 0, 'the receiver did not re-broadcast a peer transaction');
    assert.equal(ta.peers().length, 2);
  } finally {
    ingress.close();
    network.close();
  }
});

test('reconnect replay skips local transactions already committed out of the mempool', async () => {
  const f = await getAppFixture();
  const backend = createOpensslBackend();
  const network = new InMemoryNetwork();
  const ta = network.join('a');
  const tb = network.join('b');
  const appA = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  const appB = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  await Promise.all([appA.initChain(), appB.initChain()]);
  const a = new Mempool({ app: appA, config: DEFAULT_MEMPOOL_CONFIG });
  const b = new Mempool({ app: appB, config: DEFAULT_MEMPOOL_CONFIG });
  tb.onMessage((peer, message) => {
    if (message.t === 'TX') void b.add(message.tx, peer);
  });
  network.setDown('b', true);
  const gossip = new TxGossip(a, ta);
  try {
    assert.equal((await gossip.submit(f.tx.aliceSeq0)).code, 'OK');
    await appA.finalizeBlock({
      height: 1n, timeMs: BigInt(GENESIS_TIME_MS) + 5000n,
      txs: [f.tx.aliceSeq0], lastCommit: [], misbehavior: [],
    });
    await a.update(1n, [f.tx.aliceSeq0], async () => { await appA.commit(); });
    assert.equal(a.hasTxId(hex(decodeTx(f.tx.aliceSeq0, registryForProfile('devnet')).txId)), false);
    network.setDown('b', false);
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(b.size().txs, 0, 'committed transaction was not resurrected during reconnect replay');
  } finally {
    gossip.close();
    network.close();
  }
});

test('closing during local admission prevents a late broadcast and reconnect replay', async () => {
  const f = await getAppFixture();
  const backend = createOpensslBackend();
  const network = new InMemoryNetwork();
  const ta = network.join('a');
  const tb = network.join('b');
  const appA = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  const appB = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });
  await Promise.all([appA.initChain(), appB.initChain()]);
  const a = new Mempool({ app: appA, config: DEFAULT_MEMPOOL_CONFIG });
  const b = new Mempool({ app: appB, config: DEFAULT_MEMPOOL_CONFIG });
  tb.onMessage((peer, message) => {
    if (message.t === 'TX') void b.add(message.tx, peer);
  });
  const gossip = new TxGossip(a, ta);
  const pending = gossip.submit(f.tx.aliceSeq0);
  gossip.close();
  try {
    assert.equal((await pending).code, 'OK');
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(b.size().txs, 0);
  } finally {
    network.close();
  }
});
