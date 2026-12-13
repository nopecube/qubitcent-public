import { ascii, concat } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { ALGOS } from './algos.ts';
import { QC_SUITE_1 } from './suites.ts';
import type { Suite, SuiteKeys } from './suites.ts';
import type { CryptoBackend } from './types.ts';

export const suiteKeygen = async (backend: CryptoBackend, suite: Suite): Promise<SuiteKeys> => {
  // Two independent keygen calls: independent entropy for each algorithm.
  const a = await backend.keygen(suite.algoA);
  const b = await backend.keygen(suite.algoB);
  return { suiteId: suite.id, a, b };
};

export const suiteSign = async (
  backend: CryptoBackend,
  suite: Suite,
  keys: SuiteKeys,
  msg: Bytes,
  ctx: string,
): Promise<{ sigA: Bytes; sigB: Bytes }> => {
  if (keys.suiteId !== suite.id) throw new RangeError('key set belongs to a different suite');
  const c = ascii(ctx);
  const [sigA, sigB] = await Promise.all([
    backend.sign(suite.algoA, keys.a.secretKey, msg, c),
    backend.sign(suite.algoB, keys.b.secretKey, msg, c),
  ]);
  return { sigA, sigB };
};

/**
 * Verifies A first; when A fails, B is never verified. A `CryptoBackendError` is not caught: it
 * propagates and is never turned into `E_SIG_A`/`E_SIG_B`.
 */
export const suiteVerify = async (
  backend: CryptoBackend,
  suite: Suite,
  pkA: Bytes,
  pkB: Bytes,
  msg: Bytes,
  ctx: string,
  sigA: Bytes,
  sigB: Bytes,
): Promise<'OK' | 'E_SIG_A' | 'E_SIG_B'> => {
  const c = ascii(ctx);
  if (!(await backend.verify(suite.algoA, pkA, msg, c, sigA))) return 'E_SIG_A';
  if (!(await backend.verify(suite.algoB, pkB, msg, c, sigB))) return 'E_SIG_B';
  return 'OK';
};

const PK_A = ALGOS[QC_SUITE_1.algoA].pkLen;
const PK_B = ALGOS[QC_SUITE_1.algoB].pkLen;
const SIG_A = ALGOS[QC_SUITE_1.algoA].sigLen;
const SIG_B = ALGOS[QC_SUITE_1.algoB].sigLen;

const requireSuite1 = (keys: SuiteKeys): void => {
  if (keys.suiteId !== QC_SUITE_1.id) throw new RangeError('consensus key is defined for QC-SUITE-1 only');
};

/** Consensus key: pkA || pkB (2000 bytes). */
export const consKeyOf = (keys: SuiteKeys): Bytes => {
  requireSuite1(keys);
  return concat(keys.a.publicKey, keys.b.publicKey);
};

/** Consensus signature: sigA || sigB (19533 bytes). */
export const consSign = async (backend: CryptoBackend, keys: SuiteKeys, msg: Bytes, ctx: string): Promise<Bytes> => {
  requireSuite1(keys);
  const { sigA, sigB } = await suiteSign(backend, QC_SUITE_1, keys, msg, ctx);
  return concat(sigA, sigB);
};

/** A wrong-length key or signature gives false; a `CryptoBackendError` from the backend propagates. */
export const consVerify = async (
  backend: CryptoBackend,
  consKey: Bytes,
  msg: Bytes,
  ctx: string,
  sig: Bytes,
): Promise<boolean> => {
  if (consKey.length !== PK_A + PK_B || sig.length !== SIG_A + SIG_B) return false;
  const r = await suiteVerify(
    backend,
    QC_SUITE_1,
    consKey.slice(0, PK_A),
    consKey.slice(PK_A),
    msg,
    ctx,
    sig.slice(0, SIG_A),
    sig.slice(SIG_A),
  );
  return r === 'OK';
};
