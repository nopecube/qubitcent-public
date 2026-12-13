import type { P2PMessage } from './messages.ts';

/**
 * How a node talks to its peers. Delivery is asynchronous: a message is never handed to a subscriber
 * inside `broadcast` or `send`. `onMessage` accepts several subscribers; each one gets every message, in
 * registration order, with the size of the encoded message.
 */
export interface Transport {
  readonly id: string;
  broadcast(m: P2PMessage): void;
  send(peer: string, m: P2PMessage): void;
  onMessage(cb: (peer: string, m: P2PMessage, size: number) => void): void;
  /** Called when an authenticated peer becomes reachable, including a reconnect. Optional for transport adapters. */
  onPeerConnected?(cb: (peer: string) => void): () => void;
  /** The peers a message can currently reach, sorted. */
  peers(): string[];
  disconnect(peer: string, reason: string): void;
}
