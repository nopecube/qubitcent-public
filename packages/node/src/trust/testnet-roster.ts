/** Offline testnet planning. Never changes the active set or authorizes a signer. */
import {
  chainIdOf, checkGenesisMaturityHorizon, checkGenesisValidatorAllocations, fromHex, fullValidatorCertificateBlockBytes,
  hex, parseGenesis, registryForProfile, sha3_384, validatorAddress,
} from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { QubitcentApp } from '../app/app.ts';
import { rejectDuplicateNames } from './genesis-endorsements.ts';
import { assessLaunchPower } from './launch.ts';

const schema = 'qubitcent-testnet-operators/1';
const id = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const candidateKeys = ['chainName', 'networkProfile', 'addressHrp', 'genesisTimeMs', 'params', 'genesisSupply', 'reserve', 'accounts', 'validators'];
const declarations = { publicIdentity: '', controlGroup: '', failureDomain: '', identityEvidenceSha256: '', reviewedBy: '' };

function fields(value: unknown, keys: string[], path: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) {
    throw new TypeError(path + ' requires exactly ' + keys.join(', '));
  }
}

/** Assemble only the public files supplied by the operator and coordinator. */
export async function assembleTestnetGenesis(planText: string) {
  const plan: unknown = JSON.parse(planText);
  rejectDuplicateNames(planText);
  fields(plan, candidateKeys, 'testnet allocation');
  if (plan.networkProfile !== 'testnet' || plan.addressHrp !== 'tqc') throw new TypeError('expected a testnet/tqc allocation');
  if (!Array.isArray(plan.accounts) || !Array.isArray(plan.validators)) throw new TypeError('expected accounts and validators');
  const accounts: unknown[] = [...plan.accounts];
  const validators = plan.validators.map((v: unknown) => {
    fields(v, ['registration', 'balance', 'selfBond'], 'enrollment');
    const r = v.registration;
    fields(r, ['networkProfile', 'addressHrp', 'operatorPolicy', 'consKey', 'consensusAddress'], 'public registration');
    if (r.networkProfile !== 'testnet' || r.addressHrp !== 'tqc') throw new TypeError('expected a testnet/tqc registration');
    if (typeof r.operatorPolicy !== 'string' || !/^[a-f0-9]{4004}$/.test(r.operatorPolicy) ||
        typeof r.consKey !== 'string' || !/^[a-f0-9]{4000}$/.test(r.consKey) ||
        r.consensusAddress !== hex(validatorAddress(fromHex(r.consKey)))) {
      throw new TypeError('invalid public key encoding or mismatched consensus address');
    }
    accounts.push({ policy: r.operatorPolicy, balance: v.balance });
    return { operatorPolicy: r.operatorPolicy, consKey: r.consKey, selfBond: v.selfBond };
  });
  const candidate = { ...plan, accounts, validators };
  await inspectTestnetGenesis(JSON.stringify(candidate));
  return candidate;
}

/** Produce public identifiers from the actual node initializer, never from roster claims. */
export async function inspectTestnetGenesis(text: string) {
  const genesis = parseGenesis(text);
  if (genesis.networkProfile !== 'testnet' || genesis.addressHrp !== 'tqc') throw new TypeError('expected a testnet/tqc candidate');
  if (!genesis.chainName.trim()) throw new TypeError('expected a nonempty chain name');
  fields(genesis, candidateKeys, 'genesis');
  genesis.accounts.forEach(a => fields(a, ['policy', 'balance'], 'account'));
  genesis.validators.forEach(v => fields(v, ['operatorPolicy', 'consKey', 'selfBond'], 'validator'));

  const registry = registryForProfile('testnet');
  checkGenesisMaturityHorizon(genesis);
  const allocations = checkGenesisValidatorAllocations(genesis, registry);
  // The first two policy bytes encode the suite. Check all accounts, including
  // those that belong to a different operator or arrived in a prebuilt genesis.
  const accountKeys = new Set(genesis.accounts.map(a => a.policy.slice(4).toLowerCase()));
  if (genesis.validators.some(v => accountKeys.has(v.consKey.toLowerCase()))) {
    throw new TypeError('account and consensus keys must be separate');
  }
  // The block framing and each full commit entry are fixed-width. Avoid allocating a
  // certificate from an untrusted maxValidators value, including values above 100.
  const one = fullValidatorCertificateBlockBytes(1);
  const entry = fullValidatorCertificateBlockBytes(2) - one;
  if (genesis.params.maxBlockBytes < one + (genesis.params.maxValidators - 1) * entry) {
    throw new RangeError('maxBlockBytes cannot fit a full validator certificate at maxValidators');
  }
  const app = new QubitcentApp({ genesis, registry, backend: createOpensslBackend(), strict: true });
  const initial = await app.initChain();
  const active = new Map(initial.validators.map(v => [hex(validatorAddress(v.consKey)), v.power]));
  if (active.size !== allocations.length) throw new RangeError('unexpected initialized validator count');
  const validators = allocations.map(({ operator, consensusAddress, votingPower }) => {
    if (active.get(consensusAddress) !== votingPower) throw new RangeError('unexpected initialized validator power');
    active.delete(consensusAddress);
    return { operator, consensusAddress, votingPower: String(votingPower), ...declarations };
  });
  return { schema, chainId: hex(chainIdOf(genesis)), validators };
}

type Options = { campaign?: boolean; previousChainId?: string };

export async function reviewTestnetRoster(genesisText: string, rosterText: string, options: Options = {}) {
  const expected = await inspectTestnetGenesis(genesisText);
  const { previousChainId } = options;
  if (previousChainId !== undefined) {
    if (!/^[a-f0-9]{96}$/.test(previousChainId)) throw new TypeError('expected a previous chain ID in 96 lowercase hex digits');
    if (previousChainId === expected.chainId) throw new RangeError('a reset requires a new chain ID');
  }
  const input: unknown = JSON.parse(rosterText);
  rejectDuplicateNames(rosterText);
  fields(input, Object.keys(expected), 'operator roster');
  if (input.schema !== schema || input.chainId !== expected.chainId) throw new TypeError('testnet roster schema or chain ID mismatch');
  if (!Array.isArray(input.validators) || input.validators.length !== expected.validators.length) {
    throw new RangeError('one roster entry is required per genesis validator');
  }
  const remaining = new Map(expected.validators.map(v => [v.consensusAddress, v]));
  const identities = new Map<string, string>();
  const records = new Map<string, string>();
  const rows = input.validators.map((raw: unknown, i) => {
    fields(raw, Object.keys(expected.validators[0]!), 'validator record ' + (i + 1));
    const row = raw as typeof expected.validators[number];
    const bound = remaining.get(row.consensusAddress);
    if (!bound) throw new RangeError('unregistered or duplicate consensus address');
    remaining.delete(row.consensusAddress);
    if (row.operator !== bound.operator || row.votingPower !== bound.votingPower) {
      throw new RangeError('operator or voting power differs from genesis');
    }
    const { publicIdentity, controlGroup, failureDomain, identityEvidenceSha256, reviewedBy } = row;
    for (const label of [publicIdentity, controlGroup, failureDomain, reviewedBy]) {
      if (typeof label !== 'string' || !id.test(label)) throw new TypeError('expected canonical lowercase operator, control, domain and reviewer IDs');
    }
    if (reviewedBy === publicIdentity) throw new TypeError('a separate reviewer is required');
    if (typeof identityEvidenceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(identityEvidenceSha256) || /^0+$/.test(identityEvidenceSha256)) {
      throw new TypeError('expected the SHA-256 of the public identity evidence');
    }
    if ((identities.has(publicIdentity) && identities.get(publicIdentity) !== identityEvidenceSha256) ||
        (records.has(identityEvidenceSha256) && records.get(identityEvidenceSha256) !== publicIdentity)) {
      throw new TypeError('each public identity requires its own consistent evidence digest');
    }
    identities.set(publicIdentity, identityEvidenceSha256);
    records.set(identityEvidenceSha256, publicIdentity);
    return {
      consensusAddress: bound.consensusAddress, votingPower: BigInt(bound.votingPower), publicIdentity,
      controlGroup, failureDomain, operatorLabel: bound.operator,
    };
  });
  // Model all declared keys as online before outages. There are no endorsements here.
  // The mainnet launch verifier is separate and still requires signed evidence.
  const hypothetical = assessLaunchPower(rows, new Set(rows.map(v => v.consensusAddress)));
  const total = BigInt(hypothetical.totalVotingPower);
  const threshold = BigInt(hypothetical.minimumCommitPower);
  const losses = new Map<string, bigint>();
  for (const v of rows) {
    for (const key of ['control/' + v.controlGroup, 'domain/' + v.failureDomain]) {
      losses.set(key, (losses.get(key) ?? 0n) + v.votingPower);
    }
  }
  const singleLosses = [...losses.keys()].sort().map(name => {
    const lost = losses.get(name)!;
    return { name, lostPower: String(lost), remainingPower: String(total - lost), sufficient: total - lost >= threshold };
  });
  const survivesAnySingleDeclaredLoss = singleLosses.every(v => v.sufficient);
  const blockers: string[] = [];
  if (!survivesAnySingleDeclaredLoss) blockers.push('A single declared loss can prevent a commit.');
  if (options.campaign && rows.length !== 64) blockers.push('The 30-day campaign profile requires 64 active validator keys.');
  return {
    mode: options.campaign ? 'campaign' : 'rehearsal',
    result: blockers.length ? 'blocked' : 'review-required', blockers,
    chainId: expected.chainId, rosterHash: hex(sha3_384(new TextEncoder().encode(rosterText))),
    previousChainId, validatorCount: rows.length, declaredIdentities: identities.size,
    controlGroups: hypothetical.controlGroups, failureDomains: hypothetical.failureDomains,
    totalVotingPower: hypothetical.totalVotingPower, minimumCommitPower: hypothetical.minimumCommitPower,
    minimumBlockingPower: hypothetical.minimumBlockingPower, singleLosses, survivesAnySingleDeclaredLoss,
    worstPair: hypothetical.worstPair, worstRemainingPower: hypothetical.worstRemainingSignedPower,
    survivesAnyTwoDeclaredLosses: hypothetical.survivesAnyTwoDeclaredLosses,
    launchAuthorized: false,
    note: 'Assumes all keys are online before losses. Verify identity, independence, evidence, signatures and endpoints separately.',
  };
}
