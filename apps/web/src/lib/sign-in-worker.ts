import { WalletError } from './wallet-text.ts';
import type { Bytes, Policy, SuiteKeys } from '@qubitcent/core';

export async function signInWorker(keys: SuiteKeys, m: Bytes, reveal: Policy | null, signal: AbortSignal): Promise<{ tx: Bytes; durationMs: number }> {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const worker = new Worker(new URL('../workers/sign.worker.ts', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => stop(new WalletError('timeout')), 120_000);
    function stop(error?: Error) {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      worker.terminate();
      if (error) reject(error);
    }
    function abort() { stop(signal.reason ?? new Error('Signing cancelled.')); }
    function fail() { stop(new WalletError('signFailed')); }
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ id: string; ok: boolean; tx?: Bytes; durationMs?: number }>) => {
      if (event.data?.id !== id || !event.data.ok || !event.data.tx || event.data.durationMs === undefined) return fail();
      stop();
      resolve({ tx: event.data.tx, durationMs: event.data.durationMs });
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    // postMessage structured-clones the key buffers. Do not make a third copy on the main thread.
    try { worker.postMessage({ id, m, keys, reveal }); }
    catch { fail(); }
  });
}
