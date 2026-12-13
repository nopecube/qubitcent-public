import type { Bytes } from '../bytes.ts';

export type AlgoId = 'ml-dsa-65' | 'ml-dsa-87' | 'slh-dsa-sha2-192s' | 'slh-dsa-sha2-192f';

/** A key pair in portable form: `secretKey` is always `ALGOS[algo].skLen` bytes. */
export interface KeyPair {
  publicKey: Bytes;
  secretKey: Bytes;
}

export interface CryptoBackend {
  readonly name: 'openssl' | 'noble';
  keygen(algo: AlgoId): Promise<KeyPair>;
  /** Rebuilds the key pair from a portable secret key; throws RangeError on a wrong length. */
  keyFromSecret(algo: AlgoId, sk: Bytes): Promise<KeyPair>;
  /** Pure signature with a context string; throws RangeError on a wrong-length secret key. */
  sign(algo: AlgoId, sk: Bytes, msg: Bytes, ctx: Bytes): Promise<Bytes>;
  /**
   * Checks lengths first: a wrong public-key or signature length gives `false`, and so does the
   * verifier's own `false` result. Any failure after that (key import, callback error, library
   * exception) rejects with `CryptoBackendError`; it is never reported as an invalid signature.
   */
  verify(algo: AlgoId, pk: Bytes, msg: Bytes, ctx: Bytes, sig: Bytes): Promise<boolean>;
}

/** A backend failed while verifying (not an invalid signature); `cause` is the original error. */
export class CryptoBackendError extends Error {
  readonly backend: 'openssl' | 'noble';
  readonly algo: AlgoId;
  readonly cause: unknown;

  constructor(backend: 'openssl' | 'noble', algo: AlgoId, cause: unknown) {
    super(`${backend} backend failed verifying ${algo}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'CryptoBackendError';
    this.backend = backend;
    this.algo = algo;
    this.cause = cause;
  }
}
