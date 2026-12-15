import { WalletError } from './wallet-text.ts';
import type { WalletMessage } from './wallet-text.ts';
import { accountIdOf, equal, fromHex, hex, LightClientError, policyHash, trustSource, U64_MAX } from '@qubitcent/core';
import type { Bytes, Genesis, SuiteKeys } from '@qubitcent/core';
import { walletPolicy } from '@qubitcent/wallet';
import type { NodeStatus, verifyWalletAccount } from '@qubitcent/wallet';

export type Network = {
  rpc: string; witness: string; rootHeight: string; rootHashHex: string;
  chainIdHex: string; name: string; hrp: 'qc' | 'tqc';
};
export type AccountProof = Awaited<ReturnType<typeof verifyWalletAccount>>;
export const emptyNetwork: Network = {
  rpc: '', witness: '', rootHeight: '', rootHashHex: '', chainIdHex: '', name: '', hrp: 'tqc',
};
export const storageKey = 'qc.wallet.network';

// Stored values are suggestions only. Never restore a trust decision, a session or keys.
export function readNetwork(): Network {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    const clean = { ...emptyNetwork };
    for (const field of ['rpc', 'witness', 'rootHeight', 'rootHashHex', 'chainIdHex', 'name'] as const) {
      if (typeof data[field] === 'string' && data[field].length <= 2048) clean[field] = data[field];
    }
    clean.hrp = data.hrp === 'qc' ? 'qc' : 'tqc';
    return clean;
  } catch { return emptyNetwork; }
}

export function checkSettings(network: Network) {
  if (!/^[0-9a-f]{96}$/.test(network.chainIdHex)) throw new WalletError('badChain');
  if (!network.name.trim()) throw new WalletError('badName');
  if (!/^[1-9][0-9]{0,19}$/.test(network.rootHeight) || BigInt(network.rootHeight) > U64_MAX) {
    throw new WalletError('badHeight');
  }
  if ((network.hrp === 'qc' || network.rootHashHex) && !/^[0-9a-f]{64}$/.test(network.rootHashHex)) {
    throw new WalletError('badHash');
  }
  let primary, witness;
  try {
    primary = trustSource(network.rpc);
    witness = trustSource(network.witness);
  } catch {
    throw new WalletError('badRpc');
  }
  if (primary.origin === witness.origin) throw new WalletError('sameRpc');
}

export function allowTestWallet(genesis: Pick<Genesis, 'networkProfile' | 'addressHrp'>, status: Pick<NodeStatus, 'rpcMode'>) {
  return genesis.addressHrp === 'tqc' && (genesis.networkProfile === 'devnet' || genesis.networkProfile === 'testnet') &&
    (status.rpcMode === undefined || status.rpcMode === 'full');
}

// The account state at H was authenticated by the committed header at H+1.
// H+2 is therefore the first block that could include a newly submitted payment.
export function nextPaymentHeight(proofHeight: bigint) {
  const height = proofHeight + 2n;
  if (height > U64_MAX) throw new WalletError('expired');
  return height;
}

export function paymentExpiry(proofHeight: bigint, expiryMaxAhead: bigint) {
  const networkLimit = nextPaymentHeight(proofHeight) + expiryMaxAhead;
  const target = proofHeight + 100n;
  const expiry = target < networkLimit ? target : networkLimit;
  return expiry > U64_MAX ? U64_MAX : expiry;
}

export function matchesPolicy(account: AccountProof['account'], chainIdHex: string, id: Bytes, keys: SuiteKeys) {
  const policy = walletPolicy(keys);
  // An unrevealed account is bound to the original policy. Rotation preserves the original ID.
  return account.policy === null ? equal(id, accountIdOf(fromHex(chainIdHex), policy))
    : equal(policyHash(account.policy), policyHash(policy));
}

// A short public policy hint helps distinguish rotated keys at the same address.
// The filename is for sorting only. Opening both encrypted files verifies the pair.
export function backupFileName(address: string, part: 'A' | 'B', keys: SuiteKeys) {
  const cut = address.lastIndexOf('1');
  if (!/^t?qc1[a-z0-9]{8,}$/.test(address) || cut > 3) throw new RangeError('backup file name needs a bech32m address');
  const hint = hex(policyHash(walletPolicy(keys)).subarray(0, 4));
  return 'qubitcent-backup-' + address.slice(0, cut + 9) + '-' + hint + '-' + part + '.encrypted.json';
}

export function clearSecrets(keys?: SuiteKeys | null) {
  keys?.a.secretKey.fill(0);
  keys?.b.secretKey.fill(0);
}

export function pause(signal: AbortSignal, delay: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    // Like fetch, reject with the signal's own reason so callers can compare it with signal.reason.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// A signed successor may land between reads. Only retry missing numbered light headers,
// under the verifier's original timeout and the active session. Never replay submissions.
export function walletFetch(session: AbortSignal, rpc: typeof fetch = fetch, delay = 2000): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const upstream = init?.signal ?? request?.signal;
    const signal = upstream ? AbortSignal.any([session, upstream]) : session;
    const url = new URL(request?.url ?? (input instanceof URL ? input.href : input as string));
    const method = init?.method ?? request?.method ?? 'GET';
    const attempts = method === 'GET' && /\/light\/[1-9][0-9]*$/.test(url.pathname) ? 11 : 1;
    for (let i = 1; ; i++) {
      signal.throwIfAborted();
      const response = await rpc(input, { ...init, signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      if (response.status !== 404 || i === attempts) return response;
      void response.body?.cancel().catch(() => {});
      await pause(signal, delay);
    }
  };
}

// Each verifier builds a fresh light client. Keep conflict and rollback protection for the
// entire pin, while still allowing the user to look up receipts from older blocks.
export class ProofGuard {
  halted = false;
  #latestState = 0n;

  async check<T extends { height: bigint }>(kind: 'account' | 'receipt', verify: () => Promise<T>, fallback: WalletMessage) {
    if (this.halted) throw new WalletError('conflict');
    let result: T;
    try { result = await verify(); }
    catch (error) {
      if (error instanceof LightClientError && (error.code === 'CONFLICT' || error.code === 'HALTED')) {
        this.halted = true;
        throw new WalletError('conflict');
      }
      throw new WalletError(fallback);
    }
    if (this.halted) throw new WalletError('conflict');
    if (kind === 'account' && result.height < this.#latestState) {
      throw new WalletError('older');
    }
    if (result.height > this.#latestState) this.#latestState = result.height;
    return result;
  }
}
