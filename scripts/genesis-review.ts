import { readFile } from 'node:fs/promises';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import {
  checkGenesisMaturityHorizon,
  checkGenesisSupply,
  checkGenesisValidatorAllocations,
  chainIdOf,
  genesisValidatorQuorum,
  hex,
  parseGenesis,
  registryForProfile,
} from '@qubitcent/core';
import { QubitcentApp } from '@qubitcent/node';
import { reviewGenesisOperatorRoster } from './genesis-roster.ts';
import type { GenesisRosterGroup } from './genesis-roster.ts';
import { verifyGenesisEndorsements } from './genesis-endorsements.ts';

const [path, ...extra] = process.argv.slice(2);
let rosterPath: string | undefined;
let endorsementsPath: string | undefined;
let preflight = false;
let invalidArgs = false;
for (let i = 0; i < extra.length; i += 1) {
  const arg = extra[i]!;
  if (arg === '--preflight' && !preflight) preflight = true;
  else if (arg === '--roster' && !rosterPath && extra[i + 1] && !extra[i + 1]!.startsWith('--')) rosterPath = extra[++i]!;
  else if (arg === '--endorsements' && !endorsementsPath && extra[i + 1] && !extra[i + 1]!.startsWith('--')) endorsementsPath = extra[++i]!;
  else invalidArgs = true;
}
if (path === undefined || invalidArgs || (!preflight && endorsementsPath !== undefined) || (preflight && (!rosterPath || !endorsementsPath)) || path === '--help' || path === '-h') {
  process.stderr.write('Usage: node scripts/genesis-review.ts <mainnet-genesis.json> [--roster <operator-roster.csv>] [--preflight --roster <operator-roster.csv> --endorsements <endorsements.json>]\n');
  process.exitCode = path === '--help' || path === '-h' ? 0 : 2;
} else {
  try {
    const genesisText = await readFile(path, 'utf8');
    rejectDuplicateNames(genesisText, 'genesis');
    const genesis = parseGenesis(genesisText);
    if (genesis.networkProfile !== 'mainnet' || genesis.addressHrp !== 'qc') {
      throw new TypeError('candidate must explicitly declare networkProfile "mainnet" and addressHrp "qc"');
    }
    const registry = registryForProfile('mainnet');
    checkGenesisSupply(genesis);
    checkGenesisMaturityHorizon(genesis);
    const allocations = checkGenesisValidatorAllocations(genesis, registry);
    const quorum = genesisValidatorQuorum(allocations);
    const roster = rosterPath === undefined ? undefined : reviewGenesisOperatorRoster(genesis, await readFile(rosterPath, 'utf8'), { requireReviewedEvidence: preflight });
    const endorsementReport = preflight ? await verifyGenesisEndorsements(genesis, parseUniqueJson(await readFile(endorsementsPath!, 'utf8'), 'endorsement envelope'), createOpensslBackend()) : undefined;
    if (preflight && roster === undefined) throw new TypeError('preflight requires an operator roster');

    // Build the exact ledger initialization result used by nodes. This creates no keys or files.
    const app = new QubitcentApp({ genesis, registry, backend: createOpensslBackend(), strict: true });
    const initialized = await app.initChain();
    const params = genesis.params;
    const quorumResult = preflight ? (() => {
      const signed = new Set(endorsementReport!.signers.map((signer) => signer.consensusAddress));
      const signedPower = endorsementReport!.representedVotingPower;
      const lostGroups = (groups: GenesisRosterGroup[], field: 'controlGroup' | 'failureDomain') => groups.map((group) => {
        const removed = roster!.validators.filter((v) => v[field] === group.name && signed.has(v.consensusAddress)).reduce((sum, v) => sum + v.votingPower, 0n);
        const remaining = signedPower - removed;
        return { name: group.name, votingPower: group.votingPower.toString(), signedPowerLost: removed.toString(), remainingSignedPower: remaining.toString(), sufficient: remaining >= quorum.minimumCommitPower };
      });
      const signedSufficient = signedPower >= quorum.minimumCommitPower;
      const controlGroups = lostGroups(roster!.controlGroups, 'controlGroup');
      const failureDomains = lostGroups(roster!.failureDomains, 'failureDomain');
      return { signedPower: signedPower.toString(), minimumCommitPower: quorum.minimumCommitPower.toString(), signedParticipationSufficient: signedSufficient, controlGroups, failureDomains, resilientToEverySingleDeclaredGroupLoss: signedSufficient && [...controlGroups, ...failureDomains].every((group) => group.sufficient) };
    })() : undefined;
    if (quorumResult && !quorumResult.resilientToEverySingleDeclaredGroupLoss) process.exitCode = 3;
    process.stdout.write(`${JSON.stringify({
      result: 'candidate-valid-review-required',
      chainId: hex(chainIdOf(genesis)),
      networkProfile: genesis.networkProfile,
      addressHrp: genesis.addressHrp,
      genesisSupply: genesis.genesisSupply,
      validatorCount: allocations.length,
      initializedValidatorCount: initialized.validators.length,
      quorum: {
        totalVotingPower: quorum.totalVotingPower.toString(),
        minimumCommitPower: quorum.minimumCommitPower.toString(),
        minimumCommitKeys: quorum.minimumCommitKeys,
        minimumBlockingPower: quorum.minimumBlockingPower.toString(),
        minimumBlockingKeys: quorum.minimumBlockingKeys,
      },
      validators: allocations.map((v) => ({
        operator: v.operator,
        consensusAddress: v.consensusAddress,
        selfBond: v.selfBond.toString(),
        votingPower: v.votingPower.toString(),
        shareBps: v.shareBps.toString(),
      })),
      ...(roster === undefined ? {} : {
        operatorRoster: {
          validators: roster.validators.map((validator) => ({ ...validator, votingPower: validator.votingPower.toString() })),
          controlGroups: roster.controlGroups.map((group) => ({ ...group, votingPower: group.votingPower.toString(), shareBps: group.shareBps.toString() })),
          failureDomains: roster.failureDomains.map((group) => ({ ...group, votingPower: group.votingPower.toString(), shareBps: group.shareBps.toString() })),
          note: roster.note,
        },
      }),
      ...(preflight ? { preflight: { technicalReadiness: quorumResult!.resilientToEverySingleDeclaredGroupLoss, quorum: quorumResult, note: 'Single-loss diagnostic only. Mainnet validator startup additionally requires genesis:launch-check with the signed roster. Declared groups and signatures do not establish independent identity, governance approval, or launch authority.' } } : {}),
      unbondingMs: params.unbondingMs,
      notes: [
        'This is a deterministic candidate check, not authorization to launch or distribute funds.',
        'Validator shares are informational; v0.1 defines no concentration threshold.',
        'TLS peer certificates and private keys are node-local operations material and are not genesis fields.',
      ],
    }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`genesis review failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

function rejectDuplicateNames(text: string, label: string): void {
  const objects: Set<string>[] = [];
  for (const [token, literal, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon !== undefined) {
      const name = JSON.parse(literal!) as string;
      const current = objects[objects.length - 1]!;
      if (current.has(name)) throw new TypeError(`${label}: duplicate JSON property ${JSON.stringify(name)}`);
      current.add(name);
    }
  }
}

function parseUniqueJson(text: string, label: string): unknown {
  rejectDuplicateNames(text, label);
  return JSON.parse(text) as unknown;
}
