import {
  ascii,
  chainIdOf,
  checkGenesisMaturityHorizon,
  checkGenesisSupply,
  checkGenesisValidatorAllocations,
  concat,
  CONS_SIG_BYTES,
  consVerify,
  fromHex,
  genesisValidators,
  hex,
  registryForProfile,
  validatorAddress,
} from '@qubitcent/core';
import type { Bytes, CryptoBackend, Genesis } from '@qubitcent/core';
export const GENESIS_ENDORSEMENT_CONTEXT = 'qubitcent/genesis-endorsement/1';
const ENVELOPE_SCHEMA = 'qubitcent-genesis-endorsements/1';

export function rejectDuplicateNames(text: string): void {
  const objects: Set<string>[] = [];
  for (const [token, literal, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon !== undefined) {
      const name = JSON.parse(literal!) as string;
      const current = objects[objects.length - 1]!;
      if (current.has(name)) throw new TypeError(`endorsement envelope: duplicate JSON property ${JSON.stringify(name)}`);
      current.add(name);
    }
  }
}

export function genesisEndorsementMessage(chainId: Bytes, address: Bytes): Bytes {
  if (chainId.length !== 48 || address.length !== 20) throw new RangeError('invalid chain id or validator address length');
  return concat(ascii('QCG1'), chainId, address);
}

const exactKeys = (value: unknown, keys: readonly string[], path: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${path}: expected an object`);
  const o = value as Record<string, unknown>;
  const actual = Object.keys(o);
  if (actual.length !== keys.length || keys.some((k) => !Object.hasOwn(o, k))) throw new TypeError(`${path}: expected exactly ${keys.join(', ')}`);
  return o;
};

export interface GenesisEndorsementReport {
  chainId: string;
  representedVotingPower: bigint;
  totalVotingPower: bigint;
  representedShareBps: bigint;
  signers: { consensusAddress: string; votingPower: bigint }[];
}

/** Verify an off-chain endorsement envelope. It makes no governance or launch-readiness decision. */
export async function verifyGenesisEndorsements(
  genesis: Genesis,
  input: unknown,
  backend: CryptoBackend,
): Promise<GenesisEndorsementReport> {
  return verifySignatures(genesis, input, backend, undefined);
}

export const LAUNCH_CONTEXT = 'qubitcent/genesis-launch/1';
export const LAUNCH_SCHEMA = 'qubitcent-genesis-launch/1';

/** Distinct from both consensus votes and the unbound genesis-only endorsements. */
export function launchMessage(chainId: Bytes, rosterHash: Bytes, address: Bytes): Bytes {
  if (chainId.length !== 48 || rosterHash.length !== 48 || address.length !== 20) throw new RangeError('invalid launch message fields');
  return concat(ascii('QCL1'), chainId, rosterHash, address);
}

export async function verifyLaunchSignatures(
  genesis: Genesis, rosterHash: Bytes, input: unknown, backend: CryptoBackend,
): Promise<GenesisEndorsementReport> {
  if (rosterHash.length !== 48) throw new RangeError('invalid launch roster hash');
  return verifySignatures(genesis, input, backend, rosterHash);
}

async function verifySignatures(
  genesis: Genesis, input: unknown, backend: CryptoBackend, rosterHash: Bytes | undefined,
): Promise<GenesisEndorsementReport> {
  if (genesis.networkProfile !== 'mainnet' || genesis.addressHrp !== 'qc') throw new TypeError('endorsement verification requires a mainnet/qc candidate');
  const schema = rosterHash ? LAUNCH_SCHEMA : ENVELOPE_SCHEMA;
  const fields = ['schema', 'chainId', 'endorsements'];
  if (rosterHash) fields.push('rosterHash');
  const envelope = exactKeys(input, fields, 'endorsement envelope');
  if (envelope.schema !== schema) throw new TypeError(`endorsement envelope: expected schema ${schema}`);
  if (rosterHash && envelope.rosterHash !== hex(rosterHash)) throw new RangeError('launch roster hash mismatch');
  if (typeof envelope.chainId !== 'string' || !/^[0-9a-f]{96}$/.test(envelope.chainId)) {
    throw new TypeError('endorsement envelope.chainId: expected 96 lowercase hex characters');
  }
  const chainId = chainIdOf(genesis);
  const chainIdHex = hex(chainId);
  if (envelope.chainId !== chainIdHex) throw new RangeError('endorsement envelope chainId does not match the exact candidate genesis');
  if (!Array.isArray(envelope.endorsements)) throw new TypeError('endorsement envelope.endorsements: expected an array');

  const registry = registryForProfile('mainnet');
  checkGenesisSupply(genesis);
  checkGenesisMaturityHorizon(genesis);
  const allocations = checkGenesisValidatorAllocations(genesis, registry);
  const allocationByAddress = new Map(allocations.map((v) => [v.consensusAddress, v]));
  const keyByAddress = new Map(genesisValidators(genesis, registry).map((v) => [hex(validatorAddress(v.consKey)), v.consKey]));
  const seen = new Set<string>();
  const signers: GenesisEndorsementReport['signers'] = [];
  for (const [i, raw] of envelope.endorsements.entries()) {
    const entry = exactKeys(raw, ['consensusAddress', 'signature'], `endorsements[${i}]`);
    const address = entry.consensusAddress;
    const signature = entry.signature;
    if (typeof address !== 'string' || !/^[0-9a-f]{40}$/.test(address)) {
      throw new TypeError(`endorsements[${i}].consensusAddress: expected 40 lowercase hex characters`);
    }
    if (seen.has(address)) throw new RangeError(`endorsements: duplicate consensus address ${address}`);
    seen.add(address);
    const allocation = allocationByAddress.get(address);
    const consKey = keyByAddress.get(address);
    if (allocation === undefined || consKey === undefined) throw new RangeError(`endorsements[${i}]: address is not in the candidate validator set`);
    if (typeof signature !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(signature)) {
      throw new TypeError(`endorsements[${i}].signature: expected non-empty lowercase hex`);
    }
    const message = rosterHash ? launchMessage(chainId, rosterHash, fromHex(address)) : genesisEndorsementMessage(chainId, fromHex(address));
    const context = rosterHash ? LAUNCH_CONTEXT : GENESIS_ENDORSEMENT_CONTEXT;
    if (signature.length !== CONS_SIG_BYTES * 2 || !(await consVerify(backend, consKey, message, context, fromHex(signature)))) {
      throw new RangeError(`endorsements[${i}]: invalid QC-SUITE-1 signature`);
    }
    signers.push({ consensusAddress: address, votingPower: allocation.votingPower });
  }
  const representedVotingPower = signers.reduce((sum, s) => sum + s.votingPower, 0n);
  const totalVotingPower = allocations.reduce((sum, v) => sum + v.votingPower, 0n);
  return {
    chainId: chainIdHex,
    representedVotingPower,
    totalVotingPower,
    representedShareBps: representedVotingPower * 10_000n / totalVotingPower,
    signers,
  };
}
