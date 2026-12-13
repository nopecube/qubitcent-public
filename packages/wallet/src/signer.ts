import { encodeTx, suiteSign, suiteVerify, QC_SUITE_1 } from '@qubitcent/core';
import type { Bytes, CryptoBackend, SuiteKeys } from '@qubitcent/core';
import type { Policy } from '@qubitcent/core';
export class SignError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; this.name = 'SignError'; }
}
export async function signTx(backend: CryptoBackend, keys: SuiteKeys, suite: typeof QC_SUITE_1, m: Bytes, reveal: Policy | null): Promise<Bytes> {
  const { sigA, sigB } = await suiteSign(backend, suite, keys, m, 'qubitcent/tx/1');
  if (await suiteVerify(backend, suite, keys.a.publicKey, keys.b.publicKey, m, 'qubitcent/tx/1', sigA, sigB) !== 'OK') throw new SignError('SELF_CHECK_FAILED');
  return encodeTx(m, { suiteId: suite.id, sigA, sigB, reveal });
}
