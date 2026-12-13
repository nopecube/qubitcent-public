import { ALGOS } from './algos.ts';
import type { AlgoId, KeyPair } from './types.ts';

export interface Suite {
  id: number;
  name: string;
  algoA: AlgoId;
  algoB: AlgoId;
  /** 2 + pkLen(A) + pkLen(B). */
  policyLen: number;
  /** 2 + sigLen(A) + sigLen(B). */
  sigPackageLen: number;
  verifyWeight: bigint;
}

export interface SuiteKeys {
  suiteId: number;
  a: KeyPair;
  b: KeyPair;
}

const makeSuite = (id: number, name: string, algoA: AlgoId, algoB: AlgoId, verifyWeight: bigint): Suite => ({
  id,
  name,
  algoA,
  algoB,
  policyLen: 2 + ALGOS[algoA].pkLen + ALGOS[algoB].pkLen,
  sigPackageLen: 2 + ALGOS[algoA].sigLen + ALGOS[algoB].sigLen,
  verifyWeight,
});

export const QC_SUITE_1: Suite = makeSuite(0x0001, 'QC-SUITE-1', 'ml-dsa-65', 'slh-dsa-sha2-192s', 200000n);
export const QC_SUITE_T2: Suite = makeSuite(0xf002, 'QC-SUITE-T2', 'ml-dsa-87', 'slh-dsa-sha2-192s', 220000n);

export type SuiteStatus = 'ACTIVE' | 'DEPRECATED' | 'UNKNOWN';

export interface SuiteEntry {
  suite: Suite;
  activationHeight: bigint;
  deprecationHeight?: bigint;
}

export class SuiteRegistry {
  private readonly entries = new Map<number, SuiteEntry>();

  constructor(entries: SuiteEntry[]) {
    for (const e of entries) {
      if (this.entries.has(e.suite.id)) throw new RangeError(`duplicate suite id 0x${e.suite.id.toString(16)}`);
      this.entries.set(e.suite.id, e);
    }
  }

  /** Height-independent lookup (decoding needs the suite before status is checked). */
  get(id: number): Suite | undefined {
    return this.entries.get(id)?.suite;
  }

  statusAt(id: number, height: bigint): SuiteStatus {
    const e = this.entries.get(id);
    if (e === undefined || height < e.activationHeight) return 'UNKNOWN';
    if (e.deprecationHeight !== undefined && height >= e.deprecationHeight) return 'DEPRECATED';
    return 'ACTIVE';
  }
}

export const registryForProfile = (p: 'devnet' | 'testnet' | 'mainnet'): SuiteRegistry =>
  new SuiteRegistry(
    p === 'devnet'
      ? [
          { suite: QC_SUITE_1, activationHeight: 1n },
          { suite: QC_SUITE_T2, activationHeight: 1n },
        ]
      : [{ suite: QC_SUITE_1, activationHeight: 1n }],
  );
