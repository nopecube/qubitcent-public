import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chainIdOf, genesisValidatorQuorum, hex, sha3_384 } from '@qubitcent/core';
import type { CryptoBackend, Genesis } from '@qubitcent/core';
import { LAUNCH_CONTEXT, LAUNCH_SCHEMA, rejectDuplicateNames, verifyLaunchSignatures } from './genesis-endorsements.ts';
import { reviewGenesisOperatorRoster } from './genesis-roster.ts';
import type { GenesisRosterValidator } from './genesis-roster.ts';

/** Local admission policy, never a source of validator weights or a vote in consensus. */
export function assessLaunchPower(rows: readonly GenesisRosterValidator[], signed: ReadonlySet<string>) {
  const quorum = genesisValidatorQuorum(rows.map(({ votingPower }) => ({ power: votingPower })));
  const identities = new Map<string, string>();
  const groups = new Map<string, bigint>();
  const overlap = new Map<string, bigint>();
  let signedPower = 0n;
  for (const v of rows) {
    for (const label of [v.controlGroup, v.failureDomain]) {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(label)) throw new TypeError('use canonical lowercase control and failure domain IDs');
    }
    const identity = v.publicIdentity.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!identity || (identities.has(identity) && identities.get(identity) !== v.controlGroup)) {
      throw new TypeError('one public identity must have a single control group');
    }
    identities.set(identity, v.controlGroup);
    const control = 'control/' + v.controlGroup;
    const domain = 'domain/' + v.failureDomain;
    const power = signed.has(v.consensusAddress) ? v.votingPower : 0n;
    signedPower += power;
    for (const key of [control, domain]) groups.set(key, (groups.get(key) ?? 0n) + power);
    const pair = control + '/' + domain;
    overlap.set(pair, (overlap.get(pair) ?? 0n) + power);
  }
  // Controls sort before domains. A validator lost to both causes counts once.
  const names = [...groups.keys()].sort();
  let worstLoss = 0n;
  let worstPair: string[] = [];
  for (const [i, first] of names.entries()) {
    for (let j = i + 1; j < names.length; j++) {
      const second = names[j]!;
      const lost = groups.get(first)! + groups.get(second)! - (overlap.get(first + '/' + second) ?? 0n);
      if (lost > worstLoss) {
        worstLoss = lost;
        worstPair = [first, second];
      }
    }
  }
  const remaining = signedPower - worstLoss;
  return {
    validatorKeys: rows.length,
    controlGroups: new Set(rows.map(v => v.controlGroup)).size,
    failureDomains: new Set(rows.map(v => v.failureDomain)).size,
    totalVotingPower: String(quorum.totalVotingPower),
    minimumCommitPower: String(quorum.minimumCommitPower),
    minimumBlockingPower: String(quorum.minimumBlockingPower),
    signedPower: String(signedPower),
    worstPair, worstRemainingSignedPower: String(remaining),
    survivesAnyTwoDeclaredLosses: remaining >= quorum.minimumCommitPower,
  };
}

export async function reviewLaunch(home: string, genesis: Genesis, backend: CryptoBackend, mode: 'plan' | 'verify') {
  const bytes = await readFile(join(home, 'genesis-operators.csv'));
  const decode = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(data);
  const { validators } = reviewGenesisOperatorRoster(genesis, decode(bytes), { requireReviewedEvidence: true });
  const digest = sha3_384(bytes);
  const binding = { schema: LAUNCH_SCHEMA, chainId: hex(chainIdOf(genesis)), rosterHash: hex(digest) };
  if (mode === 'plan') {
    return {
      mode, signatureContext: LAUNCH_CONTEXT, unsignedTemplate: { ...binding, endorsements: [] },
      assumingEveryValidatorSigns: assessLaunchPower(validators, new Set(validators.map(v => v.consensusAddress))),
      accepted: false,
    } as const;
  }
  const text = decode(await readFile(join(home, 'genesis-launch.json')));
  const input: unknown = JSON.parse(text);
  rejectDuplicateNames(text);
  const verified = await verifyLaunchSignatures(genesis, digest, input, backend);
  const power = assessLaunchPower(validators, new Set(verified.signers.map(s => s.consensusAddress)));
  return { mode, ...binding, signers: verified.signers.length, power, accepted: power.survivesAnyTwoDeclaredLosses } as const;
}

export async function requireMainnetLaunch(home: string, genesis: Genesis, backend: CryptoBackend): Promise<void> {
  try {
    const report = await reviewLaunch(home, genesis, backend, 'verify');
    if (!report.accepted) throw new Error('insufficient signed power after two declared group losses');
  } catch (error) {
    throw new Error('mainnet signing blocked (use validator=false to observe): ' + (error as Error).message, { cause: error });
  }
}
