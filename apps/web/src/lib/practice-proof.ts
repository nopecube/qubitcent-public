// Loaded only by the practice worker. Never accept wallet keys, addresses, encoded
// messages or a chain ID from the page. Each run has its own two-account ledger.
import {
  accountIdOf, createNobleBackend, decodeTx, DEFAULT_PARAMS, executeBlock, hex, LedgerState,
  merkleProof, QC_SUITE_1, registryForProfile, sha256, taggedHash, txIdOf, txRoot, validateTx,
  verifyMerkleProof,
} from '@qubitcent/core';
import { buildTx, generateWalletKeys, parseAmount, signTx, transferFeeBounds, walletPolicy } from '@qubitcent/wallet';

export type ProofRequest = { amount: bigint; before: bigint; fee: bigint };
export type ProofEvent =
  | { type: 'encoded'; txId: string; messageBytes: number }
  | { type: 'signed'; sigABytes: number; sigBBytes: number; wireBytes: number }
  | { type: 'verified'; txId: string; root: string; after: bigint; credit: bigint; fee: bigint }
  | { type: 'error' };

const chainId = taggedHash('qubitcent/practice/isolated-ledger/1');
const recipient = taggedHash('qubitcent/practice/alex/1', chainId);

/** Compute a local transaction commitment, never a network finality certificate. */
export async function provePracticeTransfer(input: ProofRequest, emit: (event: ProofEvent) => void): Promise<void> {
  const { amount, before, fee } = input;
  if (Object.keys(input).length !== 3 || typeof amount !== 'bigint' || typeof before !== 'bigint' ||
      typeof fee !== 'bigint' || amount <= 0n || fee < 0n || before > parseAmount('10') || amount + fee > before) {
    throw new RangeError('Invalid practice quote');
  }

  const backend = createNobleBackend();
  const keys = await generateWalletKeys(backend, QC_SUITE_1);
  const policy = walletPolicy(keys);
  const accountId = accountIdOf(chainId, policy);
  const registry = registryForProfile('testnet');
  const params = DEFAULT_PARAMS;
  const options = {
    chainId, accountId, policy, epoch: 0, sequence: 0n, expiryHeight: 2n, maxFee: fee,
    body: { type: 'TRANSFER' as const, recipient, amount },
  };
  let wire: Uint8Array;
  let txId: string;
  try {
    if (transferFeeBounds(params, options, false).existing !== fee) throw new RangeError('Practice fee mismatch');
    const { m } = buildTx(options);
    txId = hex(txIdOf(m));
    emit({ type: 'encoded', txId, messageBytes: m.length });
    wire = await signTx(backend, keys, QC_SUITE_1, m, null);
  } finally {
    keys.a.secretKey.fill(0);
    keys.b.secretKey.fill(0);
  }
  const { witness } = decodeTx(wire, registry);
  emit({ type: 'signed', sigABytes: witness.sigA.length, sigBBytes: witness.sigB.length, wireBytes: wire.length });

  const initial = new LedgerState();
  initial.globals.genesisSupply = before;
  const common = { policyEpoch: 0, sequence: 0n, createdHeight: 0n };
  initial.accounts.set(hex(accountId), { ...common, id: accountId, balance: before, policy });
  initial.accounts.set(hex(recipient), { ...common, id: recipient, balance: 0n, policy: null });
  const context = { chainId, params, registry, backend, height: 1n, timeMs: 1n, lastCommit: [], misbehavior: [] };
  const { state, txResults, invariants } = await executeBlock(initial, context, [wire]);
  const result = txResults[0];
  const sender = state.account(accountId);
  const credit = state.account(recipient)?.balance;
  if (invariants.violations.length || result?.code !== 'OK' || hex(result.txId) !== txId ||
      result.fee !== fee || state.globals.feePool !== fee || credit !== amount ||
      sender?.sequence !== 1n || sender.balance !== before - amount - fee) {
    throw new Error('Practice ledger mismatch');
  }
  // The same signed bytes are still within their expiry window. Only the
  // sequence has advanced, so require the specific replay rejection.
  const replay = await validateTx({ ...context, state, height: 2n, timeMs: 2n }, wire);
  if (replay.ok || replay.code !== 'E_SEQ') throw new Error('Unexpected practice replay result');
  const root = txRoot([wire]);
  const leaf = sha256(wire);
  const path = merkleProof(sha256, [leaf], 0);
  if (!verifyMerkleProof(sha256, root, leaf, 0, 1, path)) throw new Error('Practice inclusion mismatch');
  emit({ type: 'verified', txId, root: hex(root), after: sender.balance, credit, fee: result.fee });
}
