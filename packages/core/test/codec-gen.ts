// Seeded generators and mutations shared by the codec property tests in core and node.
import {
  ADDRESS_BYTES, APP_HASH_BYTES, BLOCK_ID_FLAG, CHAIN_ID_BYTES, CONS_SIG_BYTES, HASH_BYTES, VOTE_TYPE,
} from '../src/index.ts';
import type { Block, Bytes, Commit, CommitSig, DuplicateVoteEvidence, Header, Proposal, Vote } from '../src/index.ts';

/** mulberry32: small, fast and identical on every platform. */
export function rng(s: number): () => number {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Gen {
  readonly r: () => number;
  // Signatures are large. Slice them from a seeded pool instead of drawing every byte.
  readonly #pool: Uint8Array;
  constructor(s: number) {
    this.r = rng(s);
    this.#pool = Uint8Array.from({ length: 4 * CONS_SIG_BYTES }, () => this.int(256));
  }
  int(n: number): number { return Math.floor(this.r() * n); }
  pick<T>(xs: readonly T[]): T { return xs[this.int(xs.length)]!; }
  bytes(n: number): Bytes {
    if (n > 64) {
      const at = this.int(this.#pool.length - n);
      return this.#pool.slice(at, at + n);
    }
    return Uint8Array.from({ length: n }, () => this.int(256));
  }
  /** Edge values are over-represented: that is where encoders and decoders disagree. */
  u64(): bigint { return this.pick([0n, 1n, 2n ** 32n, 2n ** 63n, 2n ** 64n - 1n, BigInt(this.int(2 ** 31)) * BigInt(this.int(2 ** 31))]); }
  u32(): number { return this.pick([0, 1, 0x7fffffff, 0xffffffff, this.int(2 ** 32)]); }
  hash(): Bytes { return this.int(8) === 0 ? new Uint8Array(HASH_BYTES) : this.bytes(HASH_BYTES); }

  header(): Header {
    return {
      chainId: this.bytes(CHAIN_ID_BYTES), height: this.u64(), timeMs: this.u64(),
      lastBlockId: this.hash(), lastCommitHash: this.hash(), dataHash: this.hash(), validatorsHash: this.hash(),
      nextValidatorsHash: this.hash(), appHash: this.bytes(APP_HASH_BYTES), lastResultsHash: this.hash(),
      evidenceHash: this.hash(), proposerAddress: this.bytes(ADDRESS_BYTES),
    };
  }
  vote(): Vote {
    return {
      type: this.pick([VOTE_TYPE.PREVOTE, VOTE_TYPE.PRECOMMIT]), height: this.u64(), round: this.u32(),
      blockId: this.int(3) === 0 ? null : this.hash(), timestampMs: this.u64(),
      validatorAddress: this.bytes(ADDRESS_BYTES), validatorIndex: this.u32(), signature: this.bytes(CONS_SIG_BYTES),
    };
  }
  proposal(): Proposal {
    return {
      height: this.u64(), round: this.u32(), polRound: this.pick([-1, 0, 1, 0x7fffffff, this.int(2 ** 31)]),
      blockId: this.hash(), timestampMs: this.u64(), signature: this.bytes(CONS_SIG_BYTES),
    };
  }
  commitSig(): CommitSig {
    const flag = this.pick([BLOCK_ID_FLAG.ABSENT, BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.NIL]);
    return flag === BLOCK_ID_FLAG.ABSENT
      ? { flag, validatorAddress: new Uint8Array(ADDRESS_BYTES), timestampMs: 0n, signature: null }
      : { flag, validatorAddress: this.bytes(ADDRESS_BYTES), timestampMs: this.u64(), signature: this.bytes(CONS_SIG_BYTES) };
  }
  commit(): Commit {
    return { height: this.u64(), round: this.u32(), blockId: this.hash(), signatures: Array.from({ length: this.int(4) }, () => this.commitSig()) };
  }
  evidence(): DuplicateVoteEvidence {
    return { voteA: this.vote(), voteB: this.vote(), validatorPower: this.u64(), totalVotingPower: this.u64(), timestampMs: this.u64() };
  }
  block(): Block {
    return {
      header: this.header(),
      txs: Array.from({ length: this.int(4) }, () => this.bytes(this.pick([0, 1, 31, 200, 1500]))),
      evidence: Array.from({ length: this.int(3) === 0 ? 1 : 0 }, () => this.evidence()),
      lastCommit: this.int(4) === 0 ? null : this.commit(),
    };
  }
}

export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Mutations that keep most structure so decoding gets past the first field. */
export function mutate(g: Gen, b: Bytes): Bytes {
  const at = b.length === 0 ? 0 : g.int(b.length);
  switch (g.int(7)) {
    case 0: { const c = b.slice(); if (c.length) c[at]! ^= 1 << g.int(8); return c; }
    case 1: { const c = b.slice(); if (c.length) c[at] = g.pick([0, 1, 2, 3, 4, 0x7f, 0x80, 0xff]); return c; }
    case 2: return b.slice(0, at);
    case 3: return concat(b, g.bytes(1 + g.int(4)));
    case 4: return concat(b.subarray(0, at), b.subarray(Math.min(b.length, at + 1 + g.int(8))));
    case 5: return concat(b.subarray(0, at), g.bytes(1 + g.int(4)), b.subarray(at));
    // Overwrite a 4-byte window with a count or length near a boundary.
    default: {
      const c = b.slice();
      const v = g.pick([0, 1, 2, 0x7fffffff, 0xffffffff, g.int(64)]);
      if (c.length >= 4) new DataView(c.buffer).setUint32(Math.min(at, c.length - 4), v, false);
      return c;
    }
  }
}
