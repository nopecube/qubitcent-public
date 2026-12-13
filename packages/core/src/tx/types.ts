import type { Bytes } from '../bytes.ts';
import type { Policy } from '../policy.ts';
import type { TxBody } from './bodies.ts';

/** The 192-byte fixed part of M (everything before body_len/body, plus body_len itself). */
export interface TxHeader {
  magic: Bytes;
  formatVersion: number;
  chainId: Bytes;
  txType: number;
  accountId: Bytes;
  policyEpoch: number;
  policyHash: Bytes;
  sequence: bigint;
  expiryHeight: bigint;
  maxFee: bigint;
}

/** W: suite_id, the two signatures, and an optional revealed policy P0 (first spend only). */
export interface Witness {
  suiteId: number;
  sigA: Bytes;
  sigB: Bytes;
  reveal: Policy | null;
}

/**
 * Structurally decoded transaction. `m` is the signed message (header and body), `bytes` the whole
 * wire encoding (M || W). Nothing here has been validated beyond structure.
 */
export interface DecodedTx {
  header: TxHeader;
  body: TxBody;
  witness: Witness;
  m: Bytes;
  bytes: Bytes;
  txId: Bytes;
  wtxId: Bytes;
}
