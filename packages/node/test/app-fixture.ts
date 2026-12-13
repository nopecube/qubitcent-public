// Test fixture for the application: a deterministic devnet genesis built from the core fixture's keys, and the
// handful of transactions the app tests need, signed once for that genesis' chain id and cached on disk.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CTX,
  QC_SUITE_1,
  TX_TYPE,
  accountIdOf,
  chainIdOf,
  consKeyOf,
  encodeBody,
  encodeM,
  encodePolicy,
  encodeTx,
  fromHex,
  hex,
  paramsToJson,
  DEFAULT_PARAMS,
  policyHash,
  suiteSign,
} from '@qubitcent/core';
import type { Bytes, Genesis, Policy, SuiteKeys, TxBody } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';
import type { Fixture } from '../../core/test/fixtures.ts';

/** Bump when the contents of the cache change. */
export const APP_FIXTURE_VERSION = '2';
/** Balance of alice and bob; the validator operators val1 and val2 start with 1e9. */
export const BIG_BALANCE = 10n ** 13n;
export const SMALL_BALANCE = 10n ** 9n;
export const SELF_BOND = 10n ** 12n;
export const RESERVE = 10n ** 15n;
export const GENESIS_TIME_MS = 1_700_000_000_000;
export const FIXTURE_AMOUNT = 1_000_000n;

export const TX_KEYS = ['aliceSeq0', 'aliceSeq1', 'aliceSeq2', 'bobSeq0', 'aliceSeq0Resigned', 'aliceSeq0Short'] as const;
export type AppTxName = (typeof TX_KEYS)[number];

export interface AppFixture {
  core: Fixture;
  genesis: Genesis;
  chainId: Bytes;
  /** Account ids of alice, bob, val1, val2 (the genesis operators, in validator order). */
  ids: { alice: Bytes; bob: Bytes; val1: Bytes; val2: Bytes };
  /**
   * aliceSeq0: alice -> bob, sequence 0, reveals P0 (the largest). aliceSeq1, aliceSeq2: alice -> bob,
   * sequences 1 and 2, no reveal. bobSeq0: bob -> alice, sequence 0, reveals P0. aliceSeq0Resigned: the same M as
   * aliceSeq0 (same tx_id) with a fresh signature (another wtx_id). aliceSeq0Short: alice -> bob, sequence 0,
   * expiry height 1 (valid in block 1 only; a different M than aliceSeq0).
   */
  tx: Record<AppTxName, Bytes>;
}

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), '.fixtures-app.json');

const buildGenesis = (f: Fixture): Genesis => {
  const operators: SuiteKeys[] = [f.alice, f.bob, f.val1, f.val2];
  const balances = [BIG_BALANCE, BIG_BALANCE, SMALL_BALANCE, SMALL_BALANCE];
  const supply = balances.reduce((s, b) => s + b, 0n) + SELF_BOND * 4n + RESERVE;
  return {
    chainName: 'qubitcent-app-test',
    networkProfile: 'devnet',
    addressHrp: 'tqc',
    genesisTimeMs: GENESIS_TIME_MS,
    params: paramsToJson(DEFAULT_PARAMS),
    genesisSupply: supply.toString(10),
    reserve: RESERVE.toString(10),
    accounts: operators.map((k, i) => ({ policy: hex(encodePolicy(policyOf(k))), balance: balances[i]!.toString(10) })),
    validators: operators.map((k, i) => ({
      operatorPolicy: hex(encodePolicy(policyOf(k))),
      consKey: hex(consKeyOf(f.cons[i]!)),
      selfBond: SELF_BOND.toString(10),
    })),
  };
};

const writeAtomic = (path: string, data: string): void => {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    if (tryRead(undefined) === null) throw e;
  }
};

const tryRead = (chainId: Bytes | undefined): Record<AppTxName, Bytes> | null => {
  try {
    const s = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { version: string; chainId: string; tx: Record<string, string> };
    if (s.version !== APP_FIXTURE_VERSION) return null;
    if (chainId !== undefined && s.chainId !== hex(chainId)) return null;
    const tx = {} as Record<AppTxName, Bytes>;
    for (const k of TX_KEYS) {
      const h = s.tx[k];
      if (h === undefined) return null;
      tx[k] = fromHex(h);
    }
    return tx;
  } catch {
    return null;
  }
};

const generate = async (f: Fixture, chainId: Bytes): Promise<Record<AppTxName, Bytes>> => {
  const backend = createOpensslBackend();
  const signed = async (keys: SuiteKeys, body: TxBody, sequence: bigint, reveal: Policy | null, expiryHeight = 1000n): Promise<Bytes> => {
    const p = policyOf(keys);
    const m = encodeM(
      {
        chainId,
        txType: TX_TYPE[body.type as keyof typeof TX_TYPE],
        accountId: accountIdOf(chainId, p),
        policyEpoch: 0,
        policyHash: policyHash(p),
        sequence,
        expiryHeight,
        maxFee: 10_000_000n,
      },
      encodeBody(body),
    );
    const { sigA, sigB } = await suiteSign(backend, QC_SUITE_1, keys, m, CTX.tx);
    return encodeTx(m, { suiteId: QC_SUITE_1.id, sigA, sigB, reveal });
  };
  const aliceId = accountIdOf(chainId, policyOf(f.alice));
  const bobId = accountIdOf(chainId, policyOf(f.bob));
  const toBob = (n: bigint): Promise<Bytes> =>
    signed(f.alice, { type: 'TRANSFER', recipient: bobId, amount: FIXTURE_AMOUNT }, n, n === 0n ? policyOf(f.alice) : null);
  const [aliceSeq0, aliceSeq1, aliceSeq2, bobSeq0, aliceSeq0Resigned, aliceSeq0Short] = await Promise.all([
    toBob(0n),
    toBob(1n),
    toBob(2n),
    signed(f.bob, { type: 'TRANSFER', recipient: aliceId, amount: FIXTURE_AMOUNT }, 0n, policyOf(f.bob)),
    toBob(0n),
    signed(f.alice, { type: 'TRANSFER', recipient: bobId, amount: FIXTURE_AMOUNT }, 0n, policyOf(f.alice), 1n),
  ]);
  const tx = { aliceSeq0, aliceSeq1, aliceSeq2, bobSeq0, aliceSeq0Resigned, aliceSeq0Short };
  writeAtomic(
    FIXTURE_PATH,
    JSON.stringify({ version: APP_FIXTURE_VERSION, chainId: hex(chainId), tx: Object.fromEntries(TX_KEYS.map((k) => [k, hex(tx[k])])) }),
  );
  return tx;
};

let cached: Promise<AppFixture> | undefined;

/** Loads the cached app fixture, or signs and caches it on first use. */
export const getAppFixture = (): Promise<AppFixture> =>
  (cached ??= (async () => {
    const core = await getFixture();
    const genesis = buildGenesis(core);
    const chainId = chainIdOf(genesis);
    const tx = tryRead(chainId) ?? (await generate(core, chainId));
    const id = (k: SuiteKeys): Bytes => accountIdOf(chainId, policyOf(k));
    return { core, genesis, chainId, ids: { alice: id(core.alice), bob: id(core.bob), val1: id(core.val1), val2: id(core.val2) }, tx };
  })());
