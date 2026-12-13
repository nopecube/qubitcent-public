import type { AlgoId } from './types.ts';

export interface AlgoParams {
  pkLen: number;
  sigLen: number;
  /** Portable secret key: ML-DSA seed xi; SLH-DSA SK.seed || SK.prf || PK.seed || PK.root. */
  skLen: number;
}

export const ALGOS: Record<AlgoId, AlgoParams> = {
  'ml-dsa-65': { pkLen: 1952, sigLen: 3309, skLen: 32 },
  'ml-dsa-87': { pkLen: 2592, sigLen: 4627, skLen: 32 },
  'slh-dsa-sha2-192s': { pkLen: 48, sigLen: 16224, skLen: 96 },
  'slh-dsa-sha2-192f': { pkLen: 48, sigLen: 35664, skLen: 96 },
};

export const isMlDsa = (algo: AlgoId): boolean => algo.startsWith('ml-dsa');

export const KEY_CACHE_MAX = 64;

/** Insertion-ordered cache for secret-key-derived objects; evicts the oldest entry beyond 64. */
export const boundedCache = <V>(): { get(k: string): V | undefined; set(k: string, v: V): void } => {
  const m = new Map<string, V>();
  return {
    get: (k) => m.get(k),
    set: (k, v) => {
      if (!m.has(k) && m.size >= KEY_CACHE_MAX) m.delete(m.keys().next().value as string);
      m.set(k, v);
    },
  };
};
