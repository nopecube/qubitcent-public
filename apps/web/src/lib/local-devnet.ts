import { agreeTrustRoot, chainIdOf, checkGenesisSupply, fromHex, hex, parseGenesis, U64_MAX } from '@qubitcent/core';
import { NodeClient } from '@qubitcent/wallet';
import { allowTestWallet, walletFetch, type Network } from './wallet-session.ts';

const rpc = 'http://127.0.0.1:26657';
const witness = 'http://127.0.0.1:26667';

// Match the node's local CORS origins. Accept the browser's serialized origin only.
export function isLocalPage(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'http:' || url.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

// Keep the genesis text intact so parseGenesis can detect duplicate names before hashing.
async function read(fetchRpc: typeof fetch, url: string, limit: number) {
  const response = await fetchRpc(url);
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Local devnet data unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      limit -= value.byteLength;
      if (limit < 0) throw new Error('Local devnet response too large');
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

/** Opt-in form suggestions only. The caller must still run pinWalletNetwork to authenticate signatures. */
export async function discoverLocalNetwork(fetchImpl: typeof fetch, pageOrigin: string): Promise<Network> {
  if (!isLocalPage(pageOrigin) || (globalThis.location && globalThis.location.origin !== pageOrigin)) {
    throw new Error('Local discovery requires a loopback page');
  }
  const fetchRpc = walletFetch(AbortSignal.timeout(10_000), fetchImpl);
  const sources = [rpc, witness].map(base => new NodeClient(base, fetchRpc));
  const statuses = await Promise.all(sources.map(source => source.status()));
  const { chainIdHex, chainName } = statuses[0];
  if (typeof chainIdHex !== 'string' || !/^[0-9a-f]{96}$/.test(chainIdHex) ||
      typeof chainName !== 'string' || !chainName.trim() || chainName.length > 2048 ||
      statuses.some(s => s.chainIdHex !== chainIdHex || s.chainName !== chainName || s.step === 'HALTED' ||
        typeof s.height !== 'string' || !/^[1-9][0-9]{0,19}$/.test(s.height) || BigInt(s.height) > U64_MAX)) {
    throw new Error('Local nodes are unavailable or disagree');
  }
  const documents = await Promise.all(sources.map(async (source, index) => {
    const genesis = parseGenesis(await read(fetchRpc, source.baseUrl + '/genesis', 4 * 1024 * 1024));
    if (genesis.networkProfile !== 'devnet' || !allowTestWallet(genesis, statuses[index]) ||
        genesis.chainName !== chainName || hex(chainIdOf(genesis)) !== chainIdHex) {
      throw new Error('Local devnet genesis mismatch');
    }
    checkGenesisSupply(genesis);
    return genesis;
  }));
  const genesis = documents[0];
  const candidates = await Promise.all(sources.map(async source => {
    const root = JSON.parse(await read(fetchRpc, source.baseUrl + '/trust-root/1', 4096));
    if (root?.height !== '1' || typeof root.headerHashHex !== 'string' || !/^[0-9a-f]{64}$/.test(root.headerHashHex) ||
        root.headerTimeMs !== String(genesis.genesisTimeMs)) throw new Error('Invalid local checkpoint');
    return { source: source.baseUrl, height: 1n, headerHash: fromHex(root.headerHashHex), headerTimeMs: BigInt(root.headerTimeMs) };
  }));
  const now = BigInt(Date.now());
  const agreed = agreeTrustRoot(candidates, now, BigInt(genesis.params.trustPeriodMs));
  if (!agreed.ok || BigInt(genesis.genesisTimeMs) > now) throw new Error('Local checkpoints disagree or are outside the trust period');
  return { rpc, witness, rootHeight: '1', rootHashHex: hex(agreed.root.headerHash), chainIdHex, name: chainName, hrp: 'tqc' };
}
