import { hex } from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import type { CheckTxResult } from '../app/app.ts';
import type { Mempool } from '../mempool/mempool.ts';
import type { P2PMessage } from './messages.ts';
import type { Transport } from './transport.ts';

const MAX_REOFFER_TXS = 256;
const MAX_REOFFER_BYTES_PER_PEER = 512 * 1024;
// Keep the retained prefix within one reconnect message batch so repeated reconnects cannot starve later entries.
const MAX_REOFFER_BYTES = MAX_REOFFER_BYTES_PER_PEER;

/**
 * Local transaction ingress and reconnect replay. Peer-originated TX messages are deliberately not
 * relayed: only transactions submitted through submit() are retained for a later authenticated link.
 */
export class TxGossip {
  readonly #mempool: Mempool;
  readonly #transport: Transport;
  readonly #local = new Map<string, Bytes>();
  #bytes = 0;
  #unsubscribe: (() => void) | null = null;
  #closed = false;

  constructor(mempool: Mempool, transport: Transport) {
    this.#mempool = mempool;
    this.#transport = transport;
    this.#unsubscribe = transport.onPeerConnected?.((peer) => this.#reoffer(peer)) ?? null;
  }

  async submit(tx: Bytes): Promise<CheckTxResult> {
    if (this.#closed) throw new Error('transaction gossip is closed');
    const ownedTx = Uint8Array.from(tx);
    const result = await this.#mempool.add(ownedTx);
    if (this.#closed) return result;
    if (result.code !== 'OK' || !result.ok) return result;

    const id = hex(result.txId);
    this.#prune();
    if (ownedTx.length <= MAX_REOFFER_BYTES) {
      const prior = this.#local.get(id);
      if (prior === undefined && this.#local.size < MAX_REOFFER_TXS && this.#bytes + ownedTx.length <= MAX_REOFFER_BYTES) {
        const owned = ownedTx.slice();
        this.#local.set(id, owned);
        this.#bytes += owned.length;
      }
    }
    this.#transport.broadcast({ t: 'TX', tx: ownedTx });
    return result;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#local.clear();
    this.#bytes = 0;
  }

  #prune(): void {
    for (const [id, tx] of this.#local) {
      if (this.#mempool.hasTxId(id)) continue;
      this.#local.delete(id);
      this.#bytes -= tx.length;
    }
  }

  #reoffer(peer: string): void {
    if (this.#closed) return;
    this.#prune();
    for (const tx of this.#local.values()) {
      const message: P2PMessage = { t: 'TX', tx };
      this.#transport.send(peer, message);
    }
  }
}
