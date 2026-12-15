// QCE-1 test vectors: `vectors gen` signs and writes the files, `vectors check` reads them and has both
// decoders (core and qce-b) agree with each recorded result. Only gen writes; check never does.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { QC_SUITE_1, QC_SUITE_T2, coreVerdict, fromHex, generateVectors, hex, registryForProfile, suiteKeygen, suiteTable, taggedHash } from '@qubitcent/core';
import type { SuiteKeys, VectorExpect, VectorFile, VectorProfile } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { decodeB, wtxIdHexB } from '@qubitcent/qce-b';

export const PROFILES: readonly VectorProfile[] = ['devnet', 'testnet'];

/** Minimum interoperability corpus shared by both profiles. New cases may extend this baseline. */
const REQUIRED_VECTOR_NAMES = [
  'transfer',
  'transfer-reveal',
  'transfer-batch-reveal',
  'decode-batch-count',
  'decode-batch-duplicate',
  'policy-rotate',
  'validator-create',
  'validator-bond',
  'validator-unbond',
  'validator-rotate-key',
  'transfer-suite-t2',
  'size-transfer-over-limit',
  'size-transfer-at-limit-trailing-bytes',
  'size-other-over-limit',
  'size-other-at-limit-trailing-bytes',
  'size-unknown-type-over-limit',
  'decode-empty-input',
  'decode-shorter-than-header',
  'decode-header-minus-one-byte',
  'decode-header-only',
  'decode-truncated-body',
  'decode-truncated-witness-one-byte',
  'decode-truncated-witness-middle',
  'decode-trailing-byte',
  'decode-trailing-byte-after-reveal',
  'decode-body-len-larger',
  'decode-body-len-smaller',
  'decode-body-len-zero',
  'decode-body-len-huge',
  'decode-rotate-body-len-smaller',
  'decode-reveal-flag-2',
  'decode-reveal-flag-255',
  'decode-reveal-flag-1-without-policy',
  'decode-witness-suite-unknown',
  'decode-reveal-policy-suite-unknown',
  'decode-rotate-new-policy-suite-unknown',
  'chain-wrong-magic',
  'chain-wrong-format-version',
  'chain-wrong-chain-id',
  'chain-wrong-magic-unknown-type',
  'type-unknown-small-body',
  'type-unknown-body-over-transfer-limit',
] as const;

/** Temp file in the same directory, fsync, rename: a reader never sees a half-written vector file. */
function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}

/** Generates both profiles' vectors with fresh keys and real signatures, then writes `<profile>.json` into `dir`. */
export async function writeVectorFiles(dir: string): Promise<void> {
  const backend = createOpensslBackend();
  const files: VectorFile[] = [];
  for (const profile of PROFILES) {
    const registry = registryForProfile(profile);
    const chainId = taggedHash(`qubitcent/vectors/${profile}/1`);
    const keys: SuiteKeys[] = [
      await suiteKeygen(backend, QC_SUITE_1),
      await suiteKeygen(backend, QC_SUITE_1),
      await suiteKeygen(backend, QC_SUITE_T2),
    ];
    const vectors = await generateVectors({ profile, chainId, registry, backend, keys });
    files.push({ profile, chainIdHex: hex(chainId), suites: suiteTable(registry), vectors });
  }
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeAtomic(join(dir, `${f.profile}.json`), `${JSON.stringify(f, null, 2)}\n`);
}

/** qce-b's verdict in the shape of a recorded expectation. */
export function qceBVerdict(bytes: Uint8Array, f: VectorFile): VectorExpect {
  const suites = new Map(f.suites.map((s) => [s.id, { policyLen: s.policyLen, sigPackageLen: s.sigPackageLen }]));
  const r = decodeB(bytes, { chainId: fromHex(f.chainIdHex), suites });
  if (!r.ok) return { ok: false, code: r.code, step: r.step };
  return { ok: true, txId: r.fields.txIdHex, wtxId: wtxIdHexB(bytes), fields: r.fields };
}

/** Decodes every vector of every profile file in `dir` with both decoders; any disagreement or deviation is a failure. */
export async function checkVectors(dir: string): Promise<{ ok: boolean; failures: string[] }> {
  const failures: string[] = [];
  for (const profile of PROFILES) {
    const path = join(dir, `${profile}.json`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      failures.push(`${profile}: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      failures.push(`${profile}: expected a vector file object`);
      continue;
    }
    const f = parsed as VectorFile;
    const registry = registryForProfile(profile);
    if (f.profile !== profile) failures.push(`${profile}: file declares profile ${String(f.profile)}`);
    if (!isDeepStrictEqual(f.suites, suiteTable(registry))) failures.push(`${profile}: suite table differs from the profile registry`);
    if (!Array.isArray(f.vectors)) {
      failures.push(`${profile}: no vector list`);
      continue;
    }
    const seen = new Set<string>();
    for (const [index, v] of f.vectors.entries()) {
      if (typeof v !== 'object' || v === null || typeof v.name !== 'string' || v.name.trim().length === 0) {
        failures.push(`${profile}: vector at index ${index} has no name`);
        continue;
      }
      const label = `${profile}/${v.name}`;
      if (seen.has(v.name)) {
        failures.push(`${label}: duplicate vector name`);
        continue;
      }
      seen.add(v.name);
      if (v.profile !== profile) failures.push(`${label}: vector declares profile ${String(v.profile)}`);
      try {
        const bytes = fromHex(v.hex);
        const core = coreVerdict(bytes, registry, fromHex(f.chainIdHex));
        const b = qceBVerdict(bytes, f);
        if (!isDeepStrictEqual(core, b)) failures.push(`${label}: core and qce-b differ: ${JSON.stringify(core)} vs ${JSON.stringify(b)}`);
        else if (!isDeepStrictEqual(core, v.expect)) failures.push(`${label}: both decoders give ${JSON.stringify(core)}, the file records ${JSON.stringify(v.expect)}`);
      } catch (e) {
        failures.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const name of REQUIRED_VECTOR_NAMES) {
      if (!seen.has(name)) failures.push(`${profile}/${name}: required vector is missing`);
    }
  }
  return { ok: failures.length === 0, failures };
}
