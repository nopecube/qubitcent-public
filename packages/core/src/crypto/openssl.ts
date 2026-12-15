process.env.UV_THREADPOOL_SIZE ??= '16';

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { ascii, concat, fromHex, hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { sha256 } from '../hash.ts';
import { ALGOS, boundedCache, isMlDsa } from './algos.ts';
import { CryptoBackendError } from './types.ts';
import type { AlgoId, CryptoBackend, KeyPair } from './types.ts';

/**
 * DER prefixes measured on OpenSSL 3.5.7 (a test compares them with freshly generated keys).
 * pkcs8: ML-DSA seed-only form (prefix || 32-byte seed); SLH-DSA (prefix || 96-byte key).
 * spki: prefix || raw public key.
 */
export const DER_PREFIXES: Record<AlgoId, { pkcs8: Bytes; spki: Bytes }> = {
  'ml-dsa-65': {
    pkcs8: fromHex('3034020100300b060960864801650304031204228020'),
    spki: fromHex('308207b2300b0609608648016503040312038207a100'),
  },
  'ml-dsa-87': {
    pkcs8: fromHex('3034020100300b060960864801650304031304228020'),
    spki: fromHex('30820a32300b060960864801650304031303820a2100'),
  },
  'slh-dsa-sha2-192s': {
    pkcs8: fromHex('3072020100300b06096086480165030403160460'),
    spki: fromHex('3040300b0609608648016503040316033100'),
  },
  'slh-dsa-sha2-192f': {
    pkcs8: fromHex('3072020100300b06096086480165030403170460'),
    spki: fromHex('3040300b0609608648016503040317033100'),
  },
};

const checkSk = (algo: AlgoId, sk: Bytes): void => {
  if (sk.length !== ALGOS[algo].skLen) throw new RangeError(`${algo}: secret key must be ${ALGOS[algo].skLen} bytes`);
};

const asBuffer = (b: Bytes): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

const importPrivate = (algo: AlgoId, sk: Bytes): KeyObject =>
  createPrivateKey({ key: asBuffer(concat(DER_PREFIXES[algo].pkcs8, sk)), format: 'der', type: 'pkcs8' });

const importPublic = (algo: AlgoId, pk: Bytes): KeyObject =>
  createPublicKey({ key: asBuffer(concat(DER_PREFIXES[algo].spki, pk)), format: 'der', type: 'spki' });

const rawPublic = (algo: AlgoId, key: KeyObject): Bytes => {
  const der = key.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(DER_PREFIXES[algo].spki.length));
};

// @types/node does not know the ML-DSA key types yet, hence the narrow local signature.
const generateAny = generateKeyPair as unknown as (
  type: string,
  cb: (err: Error | null, publicKey: KeyObject, privateKey: KeyObject) => void,
) => void;
const generate = (algo: AlgoId): Promise<{ publicKey: KeyObject; privateKey: KeyObject }> =>
  new Promise((resolve, reject) =>
    generateAny(algo, (err, publicKey, privateKey) => (err ? reject(err) : resolve({ publicKey, privateKey }))),
  );

const MAX_NATIVE_SLH_SIGNS = 3;
const MAX_IN_FLIGHT_VERIFICATIONS = 64;
const MAX_IN_FLIGHT_VERIFY_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_COALESCED_VERIFY_BYTES = 512 * 1024;

interface VerifyInput {
  publicKey: Bytes;
  message: Bytes;
  context: Bytes;
  signature: Bytes;
  bytes: number;
}

interface InFlightVerify {
  algo: AlgoId;
  input: VerifyInput;
  promise: Promise<boolean>;
}

const sameBytes = (a: Bytes, b: Bytes): boolean => a.length === b.length && Buffer.compare(asBuffer(a), asBuffer(b)) === 0;

/** Signature hash is a fast candidate index; identity still requires exact checks of every field. */
const verifyKey = (algo: AlgoId, sig: Bytes): string => createHash('sha256').update(algo, 'utf8').update(sig).digest('hex');

/** Per-backend sharing for identical verification calls while the OpenSSL callback is still pending. */
class InFlightVerifications {
  readonly #verifyImpl: typeof cryptoVerify;
  readonly #entries = new Map<string, InFlightVerify>();
  #count = 0;
  #bytes = 0;

  constructor(verifyImpl: typeof cryptoVerify) {
    this.#verifyImpl = verifyImpl;
  }

  verify(algo: AlgoId, pk: Bytes, msg: Bytes, ctx: Bytes, sig: Bytes): Promise<boolean> {
    const digest = verifyKey(algo, sig);
    const prior = this.#entries.get(digest);
    if (prior !== undefined && prior.algo === algo && sameBytes(prior.input.publicKey, pk) &&
        sameBytes(prior.input.message, msg) && sameBytes(prior.input.context, ctx) && sameBytes(prior.input.signature, sig)) {
      return prior.promise;
    }
    const bytes = pk.length + msg.length + ctx.length + sig.length;
    if (bytes > MAX_SINGLE_COALESCED_VERIFY_BYTES || prior !== undefined ||
        this.#count >= MAX_IN_FLIGHT_VERIFICATIONS || this.#bytes + bytes > MAX_IN_FLIGHT_VERIFY_BYTES) {
      return this.#run(algo, this.#snapshot(pk, msg, ctx, sig, bytes));
    }

    const input = this.#snapshot(pk, msg, ctx, sig, bytes);
    let entry!: InFlightVerify;
    let resolve!: (verified: boolean) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<boolean>((res, rej) => { resolve = res; reject = rej; });
    entry = { algo, input, promise };
    this.#entries.set(digest, entry);
    this.#count++;
    this.#bytes += input.bytes;
    const finish = (error: Error | null, verified?: boolean): void => {
      this.#remove(digest, entry);
      if (error !== null) reject(error);
      else resolve(verified as boolean);
    };
    try {
      const key = importPublic(algo, input.publicKey);
      this.#verifyImpl(null, input.message, { key, context: input.context }, input.signature, finish);
    } catch (error) {
      this.#remove(digest, entry);
      reject(error);
    }
    return promise;
  }

  #snapshot(pk: Bytes, msg: Bytes, ctx: Bytes, sig: Bytes, bytes: number): VerifyInput {
    return {
      publicKey: Uint8Array.from(pk),
      message: Uint8Array.from(msg),
      context: Uint8Array.from(ctx),
      signature: Uint8Array.from(sig),
      bytes,
    };
  }

  #run(algo: AlgoId, input: VerifyInput): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      try {
        const key = importPublic(algo, input.publicKey);
        this.#verifyImpl(null, input.message, { key, context: input.context }, input.signature,
          (error, verified) => (error ? reject(error) : resolve(verified as boolean)));
      } catch (error) {
        // node:crypto throws Error instances; anything else is wrapped so callers can rely on the type.
        reject(error instanceof Error ? error : new Error('OpenSSL verification failed', { cause: error }));
      }
    });
  }

  #remove(digest: string, entry: InFlightVerify): void {
    if (this.#entries.get(digest) !== entry) return;
    this.#entries.delete(digest);
    this.#count--;
    this.#bytes -= entry.input.bytes;
  }
}

interface SignJob {
  run: () => Promise<Bytes>;
  resolve: (signature: Bytes) => void;
  reject: (error: unknown) => void;
}

/** Limit native SLH submissions so libuv can also run verification and filesystem work. */
class SlhSignQueue {
  readonly #jobs: SignJob[] = [];
  #active = 0;

  run(job: () => Promise<Bytes>): Promise<Bytes> {
    return new Promise((resolve, reject) => {
      this.#jobs.push({ run: job, resolve, reject });
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#active < MAX_NATIVE_SLH_SIGNS && this.#jobs.length > 0) {
      const job = this.#jobs.shift()!;
      this.#active++;
      const release = (): void => {
        this.#active--;
        this.#drain();
      };
      try {
        job.run().then(
          (signature) => { job.resolve(signature); release(); },
          (error: unknown) => { job.reject(error); release(); },
        );
      } catch (error) {
        job.reject(error);
        release();
      }
    }
  }
}

// Backends in this module share libuv capacity. Each job retains its own key, message and callback.
const slhSigns = new SlhSignQueue();

/** `verifyImpl` and `signImpl` replace native calls for fault injection in tests only. */
export function createOpensslBackend(o: { verifyImpl?: typeof cryptoVerify; signImpl?: typeof cryptoSign } = {}): CryptoBackend {
  const verifyImpl = o.verifyImpl ?? cryptoVerify;
  const signImpl = o.signImpl ?? cryptoSign;
  const verifications = new InFlightVerifications(verifyImpl);
  // Private KeyObjects keyed by hex SHA-256(algo || secret key); public keys are never cached.
  const privates = boundedCache<KeyObject>();
  const privateKeyOf = (algo: AlgoId, sk: Bytes): KeyObject => {
    const k = hex(sha256(ascii(algo), sk));
    let key = privates.get(k);
    if (key === undefined) {
      key = importPrivate(algo, sk);
      privates.set(k, key);
    }
    return key;
  };

  return {
    name: 'openssl',
    async keygen(algo): Promise<KeyPair> {
      const { publicKey, privateKey } = await generate(algo);
      const jwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
      const secretKey = new Uint8Array(Buffer.from(jwk['priv'] as string, 'base64url'));
      if (secretKey.length !== ALGOS[algo].skLen) throw new Error(`${algo}: unexpected exported secret key length`);
      privates.set(hex(sha256(ascii(algo), secretKey)), privateKey);
      return { publicKey: rawPublic(algo, publicKey), secretKey };
    },
    async keyFromSecret(algo, sk): Promise<KeyPair> {
      checkSk(algo, sk);
      // SLH-DSA: PK.seed || PK.root is the tail of the secret key (identical on both backends).
      const publicKey = isMlDsa(algo) ? rawPublic(algo, createPublicKey(privateKeyOf(algo, sk))) : sk.slice(48, 96);
      return { publicKey, secretKey: sk.slice() };
    },
    async sign(algo, sk, msg, ctx): Promise<Bytes> {
      checkSk(algo, sk);
      const key = privateKeyOf(algo, sk);
      const sign = (signedMsg: Bytes, context: Bytes): Promise<Bytes> => new Promise<Bytes>((resolve, reject) =>
        signImpl(null, signedMsg, { key, context }, (err, sig) => (err ? reject(err) : resolve(new Uint8Array(sig)))),
      );
      if (isMlDsa(algo)) return sign(msg, ctx);
      // Detach before a potentially delayed FIFO submission; key is already an imported immutable KeyObject.
      const signedMsg = Uint8Array.from(msg);
      const context = Uint8Array.from(ctx);
      return slhSigns.run(() => sign(signedMsg, context));
    },
    async verify(algo, pk, msg, ctx, sig): Promise<boolean> {
      if (pk.length !== ALGOS[algo].pkLen || sig.length !== ALGOS[algo].sigLen) return false;
      try {
        return await verifications.verify(algo, pk, msg, ctx, sig);
      } catch (e) {
        throw new CryptoBackendError('openssl', algo, e);
      }
    },
  };
}
