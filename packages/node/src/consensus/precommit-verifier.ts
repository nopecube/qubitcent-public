import { createHash } from 'node:crypto';
import { ALGOS, CTX, QC_SUITE_1, ascii, equal } from '@qubitcent/core';
import type { AlgoId, Bytes, CryptoBackend, Vote } from '@qubitcent/core';

interface PrimitiveReceipt {
  algo: AlgoId;
  publicKey: Bytes;
  message: Bytes;
  context: Bytes;
  signature: Bytes;
  fingerprint: string;
}

interface VoteReceipt {
  round: number;
  forBlock: boolean;
  parts: readonly [PrimitiveReceipt, PrimitiveReceipt];
}

const fingerprint = (signature: Bytes): string => createHash('sha256').update(signature).digest('hex');

const primitive = (algo: AlgoId, publicKey: Bytes, message: Bytes, context: Bytes, signature: Bytes): PrimitiveReceipt => ({
  algo,
  publicKey: Uint8Array.from(publicKey),
  message: Uint8Array.from(message),
  context: Uint8Array.from(context),
  signature: Uint8Array.from(signature),
  fingerprint: fingerprint(signature),
});

const matches = (receipt: PrimitiveReceipt, algo: AlgoId, publicKey: Bytes, message: Bytes, context: Bytes, signature: Bytes): boolean =>
  receipt.algo === algo && equal(receipt.publicKey, publicKey) && equal(receipt.message, message) &&
  equal(receipt.context, context) && Buffer.compare(receipt.signature, signature) === 0;

/**
 * A bounded, engine-local cache of exact precommit signatures successfully verified from live votes.
 * Each validator has one slot per height. Prefer a verified vote for a block over nil and a
 * later round within that class. A miss still requires both ordinary signature checks.
 */
export class PrecommitVerifier {
  #height: bigint | null = null;
  #validatorCount = 0;
  #current = new Map<number, VoteReceipt>();
  #currentIndex: Map<string, PrimitiveReceipt[]> | null = null;
  #previousHeight: bigint | null = null;
  #previousIndex = new Map<string, PrimitiveReceipt[]>();

  enterHeight(height: bigint, validatorCount: number): void {
    if (!Number.isSafeInteger(validatorCount) || validatorCount < 0) throw new RangeError('invalid validator count');
    if (this.#height !== null && height === this.#height + 1n) {
      this.#previousHeight = this.#height;
      this.#previousIndex = this.#currentIndex ?? this.#index(this.#current);
    } else {
      this.#previousHeight = null;
      this.#previousIndex = new Map();
    }
    this.#height = height;
    this.#validatorCount = validatorCount;
    this.#current = new Map();
    this.#currentIndex = null;
  }

  /** Call only after the corresponding live precommit passed full cryptographic verification. */
  rememberVerified(vote: Pick<Vote, 'height' | 'round' | 'validatorIndex' | 'blockId'>, consKey: Bytes, message: Bytes, signature: Bytes): void {
    const { height, validatorIndex, round, blockId } = vote;
    if (height !== this.#height || !Number.isSafeInteger(validatorIndex) || validatorIndex < 0 ||
        validatorIndex >= this.#validatorCount || !Number.isSafeInteger(round) || round < 0) return;
    const prior = this.#current.get(validatorIndex);
    const forBlock = blockId !== null;
    if (prior && (prior.forBlock === forBlock ? prior.round >= round : prior.forBlock)) return;

    const algoA = QC_SUITE_1.algoA;
    const algoB = QC_SUITE_1.algoB;
    const keyALength = ALGOS[algoA].pkLen;
    const sigALength = ALGOS[algoA].sigLen;
    if (consKey.length !== keyALength + ALGOS[algoB].pkLen || signature.length !== sigALength + ALGOS[algoB].sigLen) return;
    const context = ascii(CTX.cons);
    this.#current.set(validatorIndex, {
      round,
      forBlock,
      parts: [
        primitive(algoA, consKey.subarray(0, keyALength), message, context, signature.subarray(0, sigALength)),
        primitive(algoB, consKey.subarray(keyALength), message, context, signature.subarray(sigALength)),
      ],
    });
    this.#currentIndex = null;
  }

  /** A backend view scoped to a certified height; misses retain the original backend semantics. */
  forHeight(backend: CryptoBackend, height: bigint): CryptoBackend {
    let receiptIndex: Map<string, PrimitiveReceipt[]>;
    if (height === this.#height) {
      this.#currentIndex ??= this.#index(this.#current);
      receiptIndex = this.#currentIndex;
    } else if (height === this.#previousHeight) {
      receiptIndex = this.#previousIndex;
    } else {
      return backend;
    }
    if (receiptIndex.size === 0) return backend;
    return {
      name: backend.name,
      keygen: (algo) => backend.keygen(algo),
      keyFromSecret: (algo, secret) => backend.keyFromSecret(algo, secret),
      sign: (algo, secret, message, context) => backend.sign(algo, secret, message, context),
      verify: (algo, publicKey, message, context, signature) => {
        const candidates = receiptIndex.get(fingerprint(signature));
        if (candidates?.some((receipt) => matches(receipt, algo, publicKey, message, context, signature))) return Promise.resolve(true);
        return backend.verify(algo, publicKey, message, context, signature);
      },
    };
  }

  #index(receipts: Map<number, VoteReceipt>): Map<string, PrimitiveReceipt[]> {
    const index = new Map<string, PrimitiveReceipt[]>();
    for (const receipt of receipts.values()) {
      for (const part of receipt.parts) {
        const bucket = index.get(part.fingerprint) ?? [];
        bucket.push(part);
        index.set(part.fingerprint, bucket);
      }
    }
    return index;
  }
}
