import { createNobleBackend, QC_SUITE_1 } from '@qubitcent/core';
import type { Bytes, Policy, SuiteKeys } from '@qubitcent/core';
import { signTx } from '@qubitcent/wallet';

interface SignRequest { id: string; m: Bytes; keys: SuiteKeys; reveal: Policy | null; }
type SignResponse = { id: string; ok: true; tx: Bytes; durationMs: number } | { id: string; ok: false; error: string };
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<SignRequest>) => void) | null;
  postMessage(message: SignResponse, transfer?: Transferable[]): void;
};

async function sign({ id, m, keys, reveal }: SignRequest): Promise<void> {
  const started = performance.now();
  try {
    const tx = await signTx(createNobleBackend(), keys, QC_SUITE_1, m, reveal);
    scope.postMessage({ id, ok: true, tx, durationMs: performance.now() - started }, [tx.buffer]);
  } catch {
    scope.postMessage({ id, ok: false, error: 'SIGNING_FAILED' });
  } finally {
    keys.a.secretKey.fill(0);
    keys.b.secretKey.fill(0);
  }
}

// Every outcome, including a signing failure, is reported to the page from inside sign.
scope.onmessage = (event) => { void sign(event.data); };
