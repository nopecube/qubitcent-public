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

/** What the Prometheus text needs from GET /status and the transport; a subset, so tests can build it. */
export interface PrometheusInput {
  status: {
    chainIdHex: string; chainName: string; moniker: string; version: string; height: string; step: string;
    latestBlockTimeMs: string; catchingUp: boolean; peers: number; mempool: { txs: number; bytes: number };
    signingPausedUntil?: string; signingDisabledReason?: string; invariants: 'ok' | 'violated';
  };
  summary: Record<string, MetricSummary>;
  counts: Record<string, number>;
  p2p: { bytesIn: number; bytesOut: number };
}

const label = (v: string): string => v.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
const metricName = (v: string): string => v.replace(/[^a-zA-Z0-9_]/g, '_');

/**
 * Prometheus text exposition (format 0.0.4) for operator dashboards and alerts: height and block age,
 * peers, mempool, halt and signing flags, timings and counters. Served on full RPC only, never by an observer.
 */
export function prometheusText(o: PrometheusInput): string {
  const s = o.status;
  const lines: string[] = [];
  const metric = (name: string, type: 'gauge' | 'counter', help: string, samples: [string, number | string][]): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
  };
  const flag = (b: boolean): number => (b ? 1 : 0);
  metric('qubitcent_node_info', 'gauge', 'Node identity; the value is always 1.', [[
    `{chain_id="${label(s.chainIdHex)}",chain_name="${label(s.chainName)}",moniker="${label(s.moniker)}",version="${label(s.version)}"}`, 1]]);
  metric('qubitcent_height', 'gauge', 'Last committed height.', [['', s.height]]);
  metric('qubitcent_latest_block_time_seconds', 'gauge', 'Header time of the last committed block, Unix seconds.',
    [['', (Number(s.latestBlockTimeMs) / 1000).toFixed(3)]]);
  metric('qubitcent_catching_up', 'gauge', '1 while the node is behind its peers.', [['', flag(s.catchingUp)]]);
  metric('qubitcent_halted', 'gauge', '1 after a consensus halt; the node needs an operator.', [['', flag(s.step === 'HALTED')]]);
  metric('qubitcent_signing_paused', 'gauge', '1 while a restarted signer waits for a verified commit.', [['', flag(s.signingPausedUntil !== undefined)]]);
  metric('qubitcent_signing_disabled', 'gauge', '1 while signing is disabled, for example by the observer-only guard.',
    [['', flag(s.signingDisabledReason !== undefined)]]);
  metric('qubitcent_invariants_violated', 'gauge', '1 when the state invariant check failed.', [['', flag(s.invariants === 'violated')]]);
  metric('qubitcent_peers', 'gauge', 'Connected P2P peers.', [['', s.peers]]);
  metric('qubitcent_mempool_transactions', 'gauge', 'Transactions waiting in the mempool.', [['', s.mempool.txs]]);
  metric('qubitcent_mempool_bytes', 'gauge', 'Bytes waiting in the mempool.', [['', s.mempool.bytes]]);
  metric('qubitcent_p2p_bytes_total', 'counter', 'P2P bytes since start, frames and handshakes.',
    [['{direction="in"}', o.p2p.bytesIn], ['{direction="out"}', o.p2p.bytesOut]]);
  const timings = Object.entries(o.summary).sort(([a], [b]) => (a < b ? -1 : 1));
  if (timings.length > 0) {
    metric('qubitcent_timing_milliseconds', 'gauge', 'Recent timings by name (last 10,000 samples): p50, p95, p99 and max.',
      timings.flatMap(([name, m]) => [
        [`{name="${label(name)}",quantile="0.5"}`, m.p50], [`{name="${label(name)}",quantile="0.95"}`, m.p95],
        [`{name="${label(name)}",quantile="0.99"}`, m.p99], [`{name="${label(name)}",quantile="1"}`, m.max],
      ] as [string, number][]));
  }
  const counts = Object.entries(o.counts).sort(([a], [b]) => (a < b ? -1 : 1));
  if (counts.length > 0) {
    metric('qubitcent_events_total', 'counter', 'Engine and transport event counters since start.',
      counts.map(([name, n]) => [`{name="${label(metricName(name))}"}`, n]));
  }
  return lines.join('\n') + '\n';
}
