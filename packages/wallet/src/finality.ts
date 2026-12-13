import { checkReceiptCharge, locateTransaction } from './inclusion.ts';
import { compactEvidence } from './receipt-proof.ts';
import {
  chainIdOf, decodeBlock, decodeCommit, decodeHeader, decodeTx, equal, ERROR_CODES, fromHex, headerHash,
  hex, LightClient, paramsFromJson, registryForProfile, resultsHash, trustSource, txRoot, U64_MAX,
  ValidatorSet, encodeAddress, verifyAccountProof, parseGenesis, U128_MAX,
} from '@qubitcent/core';
import type { AccountProof, Bytes, CryptoBackend, Genesis, LightProvider, TrustRoot, TxResult } from '@qubitcent/core';

export interface WalletVerificationOptions {
  primary: string;
  witness: string;
  root: TrustRoot;
  genesis: Genesis;
  backend: CryptoBackend;
  fetchImpl?: typeof fetch;
}

const MAX_RESPONSE = 16 * 1024 * 1024;
// Includes the hex encoding of a 48 KiB transaction and both paths.
const MAX_LOOKUP = 128 * 1024;
class RpcNotFound extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid RPC response');
  return value as Record<string, unknown>;
}

function decimal(value: unknown, max: bigint): bigint {
  if (typeof value !== 'string' || value.length > 39 || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('Invalid RPC integer');
  const n = BigInt(value);
  if (n > max) throw new Error('RPC integer exceeds protocol limit');
  return n;
}

function bytes(value: unknown): Uint8Array {
  if (typeof value !== 'string') throw new Error('Expected hex bytes');
  return fromHex(value);
}

function result(row: unknown): TxResult {
  const r = object(row);
  const code = r.code === 'OK' ? 'OK' : ERROR_CODES.find((entry) => entry === r.code);
  if (!code) throw new Error('Invalid transaction result code');
  return { code, txId: bytes(r.txIdHex), fee: decimal(r.fee, U128_MAX), weight: decimal(r.weight, U64_MAX) };
}

function rpcReader(fetchRpc: typeof fetch) {
  const signal = AbortSignal.timeout(60_000);
  let budget = 64 * 1024 * 1024;
  return async function read(base: string, resource: string, limit = MAX_RESPONSE) {
    const response = await fetchRpc(base + resource, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      const message = 'Receipt data unavailable: ' + resource + ' (' + response.status + ')';
      throw response.status === 404 ? new RpcNotFound(message) : new Error(message);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        budget -= value.length;
        if (size > limit || budget < 0) throw new Error('Receipt exceeds verification byte budget');
        text += decoder.decode(value, { stream: true });
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    } finally { reader.releaseLock(); }
    return text + decoder.decode();
  };
}

async function verification(options: WalletVerificationOptions) {
  const { root, genesis, backend } = options;
  const primary = trustSource(options.primary);
  const witness = trustSource(options.witness);
  if (primary.origin === witness.origin) throw new Error('Two distinct RPC origins are required');
  const params = paramsFromJson(genesis.params);
  const read = rpcReader(options.fetchImpl ?? fetch);
  const json = async (base: string, resource: string, limit?: number) => object(JSON.parse(await read(base, resource, limit)));
  function provider(source: typeof primary): LightProvider {
    return {
      id: source.origin,
      async lightBlock(height) {
        const data = await json(source.base, '/light/' + height);
        const header = decodeHeader(bytes(data.header));
        if (height !== 'latest' && header.height !== height) throw new Error('RPC returned a different light height');
        return { header, commit: decodeCommit(bytes(data.commit)), validators: ValidatorSet.fromJSON(data.validators),
          nextValidators: ValidatorSet.fromJSON(data.nextValidators) };
      },
    };
  }
  const client = new LightClient({ chainId: chainIdOf(genesis), backend, trustPeriodMs: params.trustPeriodMs,
    now: () => BigInt(Date.now()), primary: provider(primary), witnesses: [provider(witness)] });
  await client.init(root);
  return { client, json, primary, params };
}

/** Resolve a user-selected pair once and authenticate the root against the exact pinned genesis. */
export async function pinWalletNetwork(input: {
  primary: string; witness: string; chainIdHex: string; rootHeight: bigint; rootHashHex?: string;
  backend: CryptoBackend; fetchImpl?: typeof fetch;
}): Promise<WalletVerificationOptions> {
  const primary = trustSource(input.primary);
  const witness = trustSource(input.witness);
  if (primary.origin === witness.origin) throw new Error('Two distinct RPC origins are required');
  if (!/^[0-9a-f]{96}$/.test(input.chainIdHex) || input.rootHeight < 1n || input.rootHeight > U64_MAX) {
    throw new Error('Invalid chain ID or root height');
  }
  const read = rpcReader(input.fetchImpl ?? fetch);
  const sources = [primary, witness];
  const documents = await Promise.all(sources.map(async (s) => parseGenesis(await read(s.base, '/genesis'))));
  if (documents.some((g) => hex(chainIdOf(g)) !== input.chainIdHex)) throw new Error('Genesis does not match the pinned chain ID');
  if (documents[0]!.networkProfile === 'mainnet' && !/^[0-9a-f]{64}$/.test(input.rootHashHex ?? '')) {
    throw new Error('Mainnet requires an independently obtained 32-byte checkpoint hash');
  }
  const height = input.rootHeight;
  const roots = await Promise.all(sources.map(async (s) => object(JSON.parse(await read(s.base, '/trust-root/' + height)))));
  const hash = roots[0]!.headerHashHex;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) ||
      (input.rootHashHex !== undefined && input.rootHashHex !== hash) ||
      roots.some((r) => decimal(r.height, U64_MAX) !== height || r.headerHashHex !== hash)) {
    throw new Error('Trust-root checkpoints disagree');
  }
  const options = { primary: primary.base, witness: witness.base, backend: input.backend, fetchImpl: input.fetchImpl,
    genesis: documents[0]!, root: { height, headerHash: fromHex(hash), sources: sources.map((s) => s.origin) } };
  await verification(options);
  return options;
}

export async function verifyWalletAccount(options: WalletVerificationOptions & {
  accountId: Bytes;
  /** Optional readiness wait. Authentication still requires the exact signed successor of the proof's height. */
  waitForSuccessor?: (height: bigint) => Promise<void>;
}) {
  const id = new Uint8Array(options.accountId);
  const { client, json, primary } = await verification(options);
  const address = encodeAddress(options.genesis.addressHrp, id);
  const lookup = await json(primary.base, '/account/' + address + '?prove=1');
  const height = decimal(lookup.height, U64_MAX - 1n);
  const proof = object(lookup.proof) as unknown as AccountProof;
  const head = await client.verifyTo('latest');
  if (head.header.height < options.root.height) throw new Error('Latest account header predates the pinned checkpoint');
  const registry = registryForProfile(options.genesis.networkProfile);
  // An unchanged state root may already be certified. Use the height it actually authenticates.
  const current = verifyAccountProof(head.header.appHash, id, proof, registry);
  if (current) return { height: head.header.height - 1n, account: current };
  if (height + 1n < head.header.height) throw new Error('Account proof is stale');
  if (height + 1n > head.header.height) await options.waitForSuccessor?.(height + 1n);
  const next = await client.verifyTo(height + 1n);
  const account = verifyAccountProof(next.header.appHash, id, proof, registry);
  if (!account) throw new Error('Account proof is absent or invalid');
  return { height, account };
}

function fullEvidence(body: Record<string, unknown>, index: number, blockId: Bytes, dataHash: Bytes, limit: number) {
  const encoded = bytes(body.blockHex);
  if (encoded.length > limit) throw new Error('Block exceeds the chain limit');
  const block = decodeBlock(encoded);
  if (!equal(headerHash(block.header), blockId) || !equal(txRoot(block.txs), dataHash)) {
    throw new Error('Block transaction commitment mismatch');
  }
  if (!Array.isArray(body.results) || body.results.length !== block.txs.length) throw new Error('Invalid transaction result list');
  const results = body.results.map(result);
  return {
    raw: block.txs[index], execution: results[index],
    matchesResults: (root: Bytes) => equal(resultsHash(results), root),
  };
}

/** Verify transaction inclusion at H and its successful execution using the signed successor at H+1. */
export async function verifyWalletReceipt(options: WalletVerificationOptions & { txHashHex: string; waitForPending?: () => Promise<void> }) {
  const { txHashHex, genesis } = options;
  if (!/^[a-f0-9]{96}$/.test(txHashHex)) throw new Error('Expected a canonical 48-byte transaction ID');
  const { client, json, primary, params } = await verification(options);
  const route = '/tx/' + txHashHex;
  const research = genesis.networkProfile === 'devnet' || genesis.networkProfile === 'testnet';
  let requestProof = research;
  const lookup = await locateTransaction(txHashHex, async () => {
    if (requestProof) {
      try {
        return await json(primary.base, route + '?prove=1', MAX_LOOKUP);
      } catch (error) {
        // Older observers reject the new query. No other error permits a retry on the legacy route.
        if (!(error instanceof RpcNotFound)) throw error;
        requestProof = false;
      }
    }
    return json(primary.base, route, MAX_LOOKUP);
  }, options.waitForPending);
  const height = decimal(lookup.height, U64_MAX - 1n);
  const index = lookup.index;
  if (height < 1n || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new Error('Invalid transaction location');
  const certified = await client.verifyTo(height);
  const blockId = headerHash(certified.header);
  // Older full nodes can ignore the query. Once a proof is present, verification is mandatory.
  const { raw, execution, matchesResults } = research && Object.hasOwn(lookup, 'proof')
    ? compactEvidence(object(lookup.proof), index, result(lookup), certified.header.dataHash, params)
    : fullEvidence(await json(primary.base, '/block/' + height), index, blockId, certified.header.dataHash, params.maxBlockBytes);
  const tx = raw && decodeTx(raw, registryForProfile(genesis.networkProfile), params.batchTransfers === 1);
  if (!tx || !equal(tx.header.chainId, certified.header.chainId) || hex(tx.txId) !== txHashHex) {
    throw new Error('Transaction is absent from its claimed position');
  }
  const successor = await client.verifyTo(height + 1n);
  if (!equal(successor.header.lastBlockId, blockId) || !matchesResults(successor.header.lastResultsHash)) {
    throw new Error('Execution commitment mismatch');
  }
  if (!execution || hex(execution.txId) !== txHashHex || execution.code !== 'OK') throw new Error('Transaction did not execute successfully');
  checkReceiptCharge(execution, tx.header.maxFee, params.basePrice);
  // H+1 authenticates both the charge at this index and the state after the entire block H.
  return {
    height, txHashHex, blockHashHex: hex(blockId), fee: execution.fee, weight: execution.weight,
    blockPostStateHashHex: hex(successor.header.appHash),
  };
}
