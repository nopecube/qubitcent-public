import { provePracticeTransfer } from '../lib/practice-proof.ts';
import type { ProofEvent, ProofRequest } from '../lib/practice-proof.ts';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ProofRequest>) => void) | null;
  postMessage(event: ProofEvent): void;
  close(): void;
};

// One isolated run. Neither the signed bytes nor any key material leave this worker.
scope.onmessage = (event) => {
  scope.onmessage = null;
  void provePracticeTransfer(event.data, message => scope.postMessage(message))
    .catch(() => scope.postMessage({ type: 'error' }))
    .finally(() => scope.close());
};
