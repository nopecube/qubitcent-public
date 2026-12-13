import {
  BLOCK_HEADER_BYTES,
  DecodeError,
  EVIDENCE_BYTES,
  PROPOSAL_BYTES,
  Reader,
  VOTE_BYTES,
  Writer,
  concat,
  decodeCommit,
  decodeEvidence,
  decodeHeader,
  decodeProposal,
  decodeVote,
  encodeCommit,
  encodeHeader,
  encodeProposal,
  encodeVote,
  equal,
  headerHash,
} from '@qubitcent/core';
import type { Bytes, Commit, Header, Proposal, Vote } from '@qubitcent/core';

export interface CertifiedHeader {
  header: Header;
  commit: Commit;
}

export interface CommitConflictProof {
  height: bigint;
  local: CertifiedHeader;
  competing: CertifiedHeader;
}

export const P2P_FRAME_BYTES = 8 * 1024 * 1024;
/** Number of validator indexes represented by each missing-vote bitmap. */
export const VOTE_PAGE_SIZE = 16;
const MAX_CONFLICT_COMMIT_BYTES = Math.floor((P2P_FRAME_BYTES - 1) / 2) - BLOCK_HEADER_BYTES - 4;

/** Bit i (least-significant bit first) represents validator firstValidator + i. */
export interface RoundRequest {
  height: bigint;
  round: number;
  firstValidator: number;
  missingPrevotes: number;
  missingPrecommits: number;
  needProposal: boolean;
}

/** A consensus-layer message between nodes. Blocks, commits and evidence travel as their QCE-1 bytes. */
export type P2PMessage =
  | { t: 'TX'; tx: Bytes }
  | { t: 'PROPOSAL'; proposal: Proposal; block: Bytes }
  | { t: 'VOTE'; vote: Vote }
  | { t: 'STATUS'; height: bigint; round: number; step: number }
  | { t: 'BLOCK_REQUEST'; height: bigint }
  | { t: 'BLOCK_RESPONSE'; block: Bytes; commit: Bytes }
  | { t: 'EVIDENCE'; evidence: Bytes }
  | { t: 'COMMIT_CONFLICT'; proof: CommitConflictProof }
  | ({ t: 'ROUND_REQUEST' } & RoundRequest);

/** The u8 type tag that opens every encoded message. */
export const P2P_TYPE = { TX: 1, PROPOSAL: 2, VOTE: 3, STATUS: 4, BLOCK_REQUEST: 5, BLOCK_RESPONSE: 6, EVIDENCE: 7, COMMIT_CONFLICT: 8, ROUND_REQUEST: 9 } as const;

function conflictShape(proof: CommitConflictProof): boolean {
  const { height, local, competing } = proof;
  const a = headerHash(local.header);
  const b = headerHash(competing.header);
  return height > 0n && height === local.header.height && height === competing.header.height &&
    height === local.commit.height && height === competing.commit.height &&
    equal(local.header.chainId, competing.header.chainId) && !equal(a, b) &&
    equal(a, local.commit.blockId) && equal(b, competing.commit.blockId);
}

function writeCertifiedHeader(w: Writer, pair: CertifiedHeader): void {
  const commit = encodeCommit(pair.commit);
  if (commit.length > MAX_CONFLICT_COMMIT_BYTES) throw new RangeError('conflict commit exceeds its frame budget');
  w.bytes(encodeHeader(pair.header)).u32(commit.length).bytes(commit);
}

function readCertifiedHeader(r: Reader): CertifiedHeader {
  const encodedHeader = r.fixed(BLOCK_HEADER_BYTES);
  const length = r.u32();
  if (length > MAX_CONFLICT_COMMIT_BYTES) throw new DecodeError('conflict commit exceeds its frame budget');
  return { header: decodeHeader(encodedHeader), commit: decodeCommit(r.fixed(length)) };
}

/**
 * u8 type || payload. TX: the transaction bytes. PROPOSAL: encodeProposal (19589) || encoded block.
 * VOTE: encodeVote (19611). STATUS: u64 height || u32 round || u8 step. BLOCK_REQUEST: u64 height.
 * BLOCK_RESPONSE: u32 block length || block || encoded commit. EVIDENCE: encodeEvidence (39246).
 * COMMIT_CONFLICT: two consecutive (encoded header || u32 commit length || encoded commit) pairs.
 * ROUND_REQUEST: u64 height || u32 round || u32 firstValidator || u16 missingPrevotes ||
 * u16 missingPrecommits || u8 needProposal. Each bitmap uses least-significant-bit-first validator indexes.
 */
export function encodeP2P(m: P2PMessage): Bytes {
  const w = new Writer().u8(P2P_TYPE[m.t]);
  switch (m.t) {
    case 'TX':
      return w.bytes(m.tx).finish();
    case 'PROPOSAL':
      return concat(w.finish(), encodeProposal(m.proposal), m.block);
    case 'VOTE':
      return concat(w.finish(), encodeVote(m.vote));
    case 'STATUS':
      return w.u64(m.height).u32(m.round).u8(m.step).finish();
    case 'BLOCK_REQUEST':
      return w.u64(m.height).finish();
    case 'BLOCK_RESPONSE':
      return concat(w.u32(m.block.length).finish(), m.block, m.commit);
    case 'EVIDENCE':
      if (m.evidence.length !== EVIDENCE_BYTES) throw new RangeError(`evidence must be ${EVIDENCE_BYTES} bytes`);
      return w.bytes(m.evidence).finish();
    case 'COMMIT_CONFLICT':
      if (!conflictShape(m.proof)) throw new RangeError('inconsistent certified-header pair');
      writeCertifiedHeader(w, m.proof.local);
      writeCertifiedHeader(w, m.proof.competing);
      return w.finish();
    case 'ROUND_REQUEST':
      if (typeof m.needProposal !== 'boolean') throw new RangeError('needProposal must be a boolean');
      return w.u64(m.height).u32(m.round).u32(m.firstValidator)
        .u16(m.missingPrevotes).u16(m.missingPrecommits).u8(m.needProposal ? 1 : 0).finish();
  }
}

/** Strict inverse of encodeP2P: an unknown type, a short or overlong payload or a malformed part throws DecodeError. */
export function decodeP2P(b: Bytes): P2PMessage {
  const r = new Reader(b);
  const type = r.u8();
  switch (type) {
    case P2P_TYPE.TX:
      return { t: 'TX', tx: r.rest() };
    case P2P_TYPE.PROPOSAL: {
      const proposal = decodeProposal(r.fixed(PROPOSAL_BYTES));
      return { t: 'PROPOSAL', proposal, block: r.rest() };
    }
    case P2P_TYPE.VOTE: {
      const vote = decodeVote(r.fixed(VOTE_BYTES));
      r.end();
      return { t: 'VOTE', vote };
    }
    case P2P_TYPE.STATUS: {
      const m: P2PMessage = { t: 'STATUS', height: r.u64(), round: r.u32(), step: r.u8() };
      r.end();
      return m;
    }
    case P2P_TYPE.BLOCK_REQUEST: {
      const m: P2PMessage = { t: 'BLOCK_REQUEST', height: r.u64() };
      r.end();
      return m;
    }
    case P2P_TYPE.BLOCK_RESPONSE: {
      const block = r.fixed(r.u32());
      return { t: 'BLOCK_RESPONSE', block, commit: r.rest() };
    }
    case P2P_TYPE.EVIDENCE: {
      const evidence = r.fixed(EVIDENCE_BYTES);
      r.end();
      decodeEvidence(evidence); // structure check only; the bytes travel on
      return { t: 'EVIDENCE', evidence };
    }
    case P2P_TYPE.COMMIT_CONFLICT: {
      const local = readCertifiedHeader(r);
      const competing = readCertifiedHeader(r);
      r.end();
      const proof = { height: local.header.height, local, competing };
      if (!conflictShape(proof)) throw new DecodeError('inconsistent certified-header pair');
      return { t: 'COMMIT_CONFLICT', proof };
    }
    case P2P_TYPE.ROUND_REQUEST: {
      const height = r.u64();
      const round = r.u32();
      const firstValidator = r.u32();
      const missingPrevotes = r.u16();
      const missingPrecommits = r.u16();
      const proposalFlag = r.u8();
      if (proposalFlag > 1) throw new DecodeError('invalid ROUND_REQUEST needProposal flag');
      r.end();
      return {
        t: 'ROUND_REQUEST', height, round, firstValidator, missingPrevotes,
        missingPrecommits, needProposal: proposalFlag === 1,
      };
    }
    default:
      throw new DecodeError(`unknown p2p message type ${type}`);
  }
}
