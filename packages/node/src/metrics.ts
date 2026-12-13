export type MetricName = 'sign_ms' | 'verify_ms' | 'block_interval_ms' | 'process_proposal_ms';

export interface MetricSummary {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** One committed block as the engine saw it. */
export interface BlockRecord {
  height: bigint;
  txs: number;
  /** Length of the encoded block. */
  bytes: number;
  /** Signature bytes in this block's lastCommit. */
  commitSigBytes: number;
  /** Time since the previous commit of this node (0 for the first). */
  intervalMs: number;
}

/** Most recent samples kept per name, and most recent block records: a long-running node stays bounded. */
const MAX_SAMPLES = 10_000;
const MAX_BLOCKS = 10_000;

/** Nearest-rank percentile of an ascending list. */
const nearestRank = (sorted: number[], p: number): number => sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1]!;

/** In-process measurements of the node (F21): timings as raw samples, counters, and per-block records. */
export class Metrics {
  readonly #samples = new Map<MetricName, number[]>();
  readonly #counts = new Map<string, number>();
  readonly #blocks: BlockRecord[] = [];

  observe(name: MetricName, v: number): void {
    let list = this.#samples.get(name);
    if (list === undefined) {
      list = [];
      this.#samples.set(name, list);
    }
    list.push(v);
    if (list.length > MAX_SAMPLES) list.shift();
  }

  count(name: string, n = 1): void {
    this.#counts.set(name, (this.#counts.get(name) ?? 0) + n);
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const k of [...this.#counts.keys()].sort()) out[k] = this.#counts.get(k)!;
    return out;
  }

  /** Nearest-rank percentiles per observed name; names without samples are absent. */
  summary(): Record<string, MetricSummary> {
    const out: Record<string, MetricSummary> = {};
    for (const name of [...this.#samples.keys()].sort()) {
      const sorted = [...this.#samples.get(name)!].sort((a, b) => a - b);
      out[name] = {
        n: sorted.length,
        p50: nearestRank(sorted, 50),
        p95: nearestRank(sorted, 95),
        p99: nearestRank(sorted, 99),
        max: sorted[sorted.length - 1]!,
      };
    }
    return out;
  }

  recordBlock(b: BlockRecord): void {
    this.#blocks.push({ ...b });
    if (this.#blocks.length > MAX_BLOCKS) this.#blocks.shift();
  }

  blocks(): BlockRecord[] {
    return this.#blocks.map((b) => ({ ...b }));
  }
}
