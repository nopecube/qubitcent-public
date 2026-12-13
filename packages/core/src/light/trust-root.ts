import { equal } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';

/** A (height, header hash) pair that independent sources agree on; the light client starts from it. */
export interface TrustRoot {
  height: bigint;
  headerHash: Bytes;
  /** The agreeing sources, sorted. */
  sources: string[];
}

/** One source's answer: the header it holds at `height`. */
export interface TrustRootCandidate {
  source: string;
  height: bigint;
  headerHash: Bytes;
  headerTimeMs: bigint;
}

export type TrustRootAgreement = { ok: true; root: TrustRoot } | { ok: false; reason: string };

/**
 * Picks the trust root that at least `minSources` distinct sources report identically (design §13). A source
 * counts once: only its first candidate is used. Any two sources reporting the same height with another hash or
 * another header time disagree, and then there is no root at all. Otherwise the (height, hash) reported by the
 * most sources wins, a tie going to the higher height; its header may be at most `maxAgeMs` old. No signature
 * is checked here: `LightClient.init` verifies the root's commit.
 */
export function agreeTrustRoot(cands: TrustRootCandidate[], nowMs: bigint, maxAgeMs: bigint, minSources = 2): TrustRootAgreement {
  if (!Number.isSafeInteger(minSources) || minSources < 1) throw new RangeError('minSources must be a positive integer');
  const first = new Map<string, TrustRootCandidate>();
  for (const c of cands) if (!first.has(c.source)) first.set(c.source, c);
  // Same height with the same hash and time is one group; same height with anything else is a disagreement.
  const groups = new Map<bigint, { cand: TrustRootCandidate; sources: string[] }>();
  for (const c of first.values()) {
    const g = groups.get(c.height);
    if (g === undefined) groups.set(c.height, { cand: c, sources: [c.source] });
    else if (!equal(g.cand.headerHash, c.headerHash) || g.cand.headerTimeMs !== c.headerTimeMs) return { ok: false, reason: 'sources disagree' };
    else g.sources.push(c.source);
  }
  let best: { cand: TrustRootCandidate; sources: string[] } | undefined;
  for (const g of groups.values()) {
    if (best === undefined || g.sources.length > best.sources.length || (g.sources.length === best.sources.length && g.cand.height > best.cand.height)) {
      best = g;
    }
  }
  if (best === undefined || best.sources.length < minSources) return { ok: false, reason: 'not enough sources' };
  if (nowMs - best.cand.headerTimeMs > maxAgeMs) return { ok: false, reason: 'too old' };
  return { ok: true, root: { height: best.cand.height, headerHash: Uint8Array.from(best.cand.headerHash), sources: [...best.sources].sort() } };
}
