import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_192f, slh_dsa_sha2_192s } from '@noble/post-quantum/slh-dsa.js';
import { ascii, hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { sha256 } from '../hash.ts';
import { ALGOS, boundedCache, isMlDsa } from './algos.ts';
import { CryptoBackendError } from './types.ts';
import type { AlgoId, CryptoBackend, KeyPair } from './types.ts';

interface NobleSig {
  keygen(seed?: Bytes): { publicKey: Bytes; secretKey: Bytes };
  sign(msg: Bytes, secretKey: Bytes, opts?: { context?: Bytes }): Bytes;
  verify(sig: Bytes, msg: Bytes, publicKey: Bytes, opts?: { context?: Bytes }): boolean;
}

const IMPL: Record<AlgoId, NobleSig> = {
  'ml-dsa-65': ml_dsa65,
  'ml-dsa-87': ml_dsa87,
  'slh-dsa-sha2-192s': slh_dsa_sha2_192s,
  'slh-dsa-sha2-192f': slh_dsa_sha2_192f,
};

const checkSk = (algo: AlgoId, sk: Bytes): void => {
  if (sk.length !== ALGOS[algo].skLen) throw new RangeError(`${algo}: secret key must be ${ALGOS[algo].skLen} bytes`);
};

/** `verifyImpl` replaces the library verifier; it exists for fault injection in tests only. */
export function createNobleBackend(
  o: { verifyImpl?: (algo: AlgoId, sig: Bytes, msg: Bytes, pk: Bytes, ctx: Bytes) => boolean } = {},
): CryptoBackend {
  // Noble's expanded ML-DSA secret keys, derived from the portable seed.
  const expanded = boundedCache<Bytes>();
  const signingKey = (algo: AlgoId, sk: Bytes): Bytes => {
    if (!isMlDsa(algo)) return sk;
    const k = hex(sha256(ascii(algo), sk));
    let e = expanded.get(k);
    if (e === undefined) {
      e = IMPL[algo].keygen(sk).secretKey;
      expanded.set(k, e);
    }
    return e;
  };
  // SLH-DSA public key is PK.seed || PK.root = sk[48..96]; ML-DSA is derived from the seed.
  const publicOf = (algo: AlgoId, sk: Bytes): Bytes => (isMlDsa(algo) ? IMPL[algo].keygen(sk).publicKey : sk.slice(48, 96));

  return {
    name: 'noble',
    async keygen(algo) {
      // The portable secret key is the 32-byte ML-DSA seed (noble would return the expanded key)
      // or noble's 96-byte SLH-DSA key.
      if (isMlDsa(algo)) return this.keyFromSecret(algo, crypto.getRandomValues(new Uint8Array(ALGOS[algo].skLen)));
      const kp = IMPL[algo].keygen();
      return { publicKey: kp.publicKey, secretKey: kp.secretKey };
    },
    async keyFromSecret(algo, sk): Promise<KeyPair> {
      checkSk(algo, sk);
      return { publicKey: publicOf(algo, sk), secretKey: sk.slice() };
    },
    async sign(algo, sk, msg, ctx) {
      checkSk(algo, sk);
      return IMPL[algo].sign(msg, signingKey(algo, sk), { context: ctx });
    },
    async verify(algo, pk, msg, ctx, sig) {
      if (pk.length !== ALGOS[algo].pkLen || sig.length !== ALGOS[algo].sigLen) return false;
      try {
        return o.verifyImpl === undefined
          ? IMPL[algo].verify(sig, msg, pk, { context: ctx })
          : o.verifyImpl(algo, sig, msg, pk, ctx);
      } catch (e) {
        throw new CryptoBackendError('noble', algo, e);
      }
    },
  };
}
