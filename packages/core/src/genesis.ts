import { fromHex, hex, Reader, U128_MAX, U64_MAX } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import type { SuiteRegistry } from './crypto/suites.ts';
import { BLOCK_ID_FLAG, CONS_SIG_BYTES, type Block } from './consensus/types.ts';
import { encodeBlock } from './consensus/codec.ts';
import { sha3_384 } from './hash.ts';
import { paramsFromJson, parseDecimal } from './params.ts';
import type { ParamsJson } from './params.ts';
import { accountIdOf, readPolicy, validatorAddress } from './policy.ts';

const CONS_KEY_LEN = 2000;
export const MAINNET_MAX_VALIDATORS = 100;

function requireExactKeys(value: unknown, expected: readonly string[], path: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${path}: expected an object`);
  const allowed = new Set(expected);
  const actual = Object.keys(value);
  const unknown = actual.find((key) => !allowed.has(key));
  if (unknown !== undefined) throw new TypeError(`${path}: unknown field ${unknown}`);
  const present = new Set(actual);
  const missing = expected.find((key) => !present.has(key));
  if (missing !== undefined) throw new TypeError(`${path}: missing field ${missing}`);
}

/** Encoded empty post-genesis block carrying a full all-signed certificate for `validatorCount` entries. */
export function fullValidatorCertificateBlockBytes(validatorCount: number): number {
  if (!Number.isSafeInteger(validatorCount) || validatorCount < 1 || validatorCount > MAINNET_MAX_VALIDATORS) {
    throw new RangeError(`validatorCount must be in 1..${MAINNET_MAX_VALIDATORS}`);
  }
  const zero = (n: number): Bytes => new Uint8Array(n);
  const block: Block = {
    header: {
      chainId: zero(48), height: 2n, timeMs: 1n,
      lastBlockId: zero(32), lastCommitHash: zero(32), dataHash: zero(32),
      validatorsHash: zero(32), nextValidatorsHash: zero(32), appHash: zero(48),
      lastResultsHash: zero(32), evidenceHash: zero(32), proposerAddress: zero(20),
    },
    txs: [],
    evidence: [],
    lastCommit: {
      height: 1n,
      round: 0,
      blockId: zero(32),
      signatures: Array.from({ length: validatorCount }, (_, i) => {
        const validatorAddress = zero(20);
        new DataView(validatorAddress.buffer).setUint32(16, i);
        return { flag: BLOCK_ID_FLAG.COMMIT, validatorAddress, timestampMs: 1n, signature: zero(CONS_SIG_BYTES) };
      }),
    },
  };
  return encodeBlock(block).length;
}

function canonicalString(value: string): string {
  // With Unicode matching, a valid surrogate pair is one code point outside this range.
  if (/[\ud800-\udfff]/u.test(value)) throw new TypeError('canonicalJson: unpaired Unicode surrogate');
  return JSON.stringify(value);
}

/**
 * RFC 8785 subset: sorted keys (UTF-16 code unit order), no whitespace, safe integers, strings,
 * booleans, null, arrays and objects. Floats, bigint, undefined, functions and symbols throw TypeError.
 */
export function canonicalJson(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'string':
      return canonicalString(v);
    case 'number':
      if (!Number.isSafeInteger(v)) throw new TypeError(`canonicalJson: not a safe integer: ${v}`);
      return String(v);
    case 'object': {
      if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o)
        .sort()
        .map((k) => `${canonicalString(k)}:${canonicalJson(o[k])}`)
        .join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}

export interface Genesis {
  chainName: string;
  networkProfile: 'devnet' | 'testnet' | 'mainnet';
  addressHrp: 'tqc' | 'qc';
  genesisTimeMs: number;
  params: ParamsJson;
  /** Decimal strings below. */
  genesisSupply: string;
  reserve: string;
  /** `policy` is enc(P0) in hex: account_id depends on chain_id, which is the digest of this document. */
  accounts: { policy: string; balance: string }[];
  validators: { operatorPolicy: string; consKey: string; selfBond: string }[];
}

function checkBatchProfile(g: Pick<Genesis, 'networkProfile' | 'addressHrp' | 'params'>): void {
  if (g.params.batchTransfers !== undefined &&
      (g.addressHrp !== 'tqc' || (g.networkProfile !== 'devnet' && g.networkProfile !== 'testnet'))) {
    throw new RangeError('genesis.params.batchTransfers: requires a devnet or testnet with tqc addresses');
  }
}

/** Scans an already parsed JSON document for object names the native parser would collapse. */
function rejectDuplicateNames(text: string): void {
  const objects: Set<string>[] = [];
  for (const [token, nameLiteral, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') {
      objects.push(new Set());
    } else if (token === '}') {
      objects.pop();
    } else if (colon !== undefined) {
      const name = JSON.parse(nameLiteral!) as string;
      const names = objects[objects.length - 1]!;
      if (names.has(name)) throw new TypeError(`genesis: duplicate JSON property ${JSON.stringify(name)}`);
      names.add(name);
    }
  }
}

/** Reads genesis text without accepting non-I-JSON names or hashing invalid Unicode. */
export function parseGenesis(text: string): Genesis {
  const value: unknown = JSON.parse(text);
  rejectDuplicateNames(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('genesis: expected an object');
  const g = value as Partial<Genesis>;
  if (g.networkProfile === 'mainnet') {
    requireExactKeys(value, ['chainName', 'networkProfile', 'addressHrp', 'genesisTimeMs', 'params', 'genesisSupply', 'reserve', 'accounts', 'validators'], 'genesis');
  }
  if (typeof g.chainName !== 'string') throw new TypeError('genesis.chainName: expected a string');
  if (g.networkProfile !== 'devnet' && g.networkProfile !== 'testnet' && g.networkProfile !== 'mainnet') {
    throw new TypeError('genesis.networkProfile: expected devnet, testnet or mainnet');
  }
  if (g.networkProfile === 'mainnet' && g.chainName.trim().length === 0) throw new TypeError('genesis.chainName: mainnet requires a non-empty name');
  if (g.addressHrp !== 'tqc' && g.addressHrp !== 'qc') throw new TypeError('genesis.addressHrp: expected tqc or qc');
  if (g.networkProfile === 'mainnet' && g.addressHrp !== 'qc') throw new TypeError('genesis.addressHrp: mainnet requires qc');
  if (typeof g.genesisTimeMs !== 'number' || !Number.isSafeInteger(g.genesisTimeMs) || g.genesisTimeMs < 0) {
    throw new TypeError('genesis.genesisTimeMs: expected a non-negative safe integer');
  }
  if (!Array.isArray(g.accounts) || !Array.isArray(g.validators)) throw new TypeError('genesis: accounts and validators must be arrays');
  if (g.networkProfile === 'mainnet') {
    g.accounts.forEach((account, i) => requireExactKeys(account, ['policy', 'balance'], `genesis.accounts[${i}]`));
    g.validators.forEach((validator, i) => requireExactKeys(validator, ['operatorPolicy', 'consKey', 'selfBond'], `genesis.validators[${i}]`));
  }
  if (g.params === undefined) throw new TypeError('genesis.params: required');
  paramsFromJson(g.params);
  checkBatchProfile({ networkProfile: g.networkProfile, addressHrp: g.addressHrp, params: g.params });
  canonicalJson(value);
  return g as Genesis;
}

/** A genesis amount: canonical decimal string (TypeError otherwise) no greater than U128_MAX (RangeError otherwise). */
function parseAmount(v: unknown, what: string): bigint {
  const n = parseDecimal(v, what);
  if (n > U128_MAX) throw new RangeError(`${what}: exceeds the u128 maximum`);
  return n;
}

export function chainIdOf(g: Genesis): Bytes {
  // Programmatically supplied genesis objects (including snapshot imports) may bypass parseGenesis.
  checkBatchProfile(g);
  return sha3_384(new TextEncoder().encode(canonicalJson(g)));
}

function accountIdFromPolicyHex(chainId: Bytes, h: string, reg: SuiteRegistry): Bytes {
  const r = new Reader(fromHex(h));
  const p0 = readPolicy(r, reg);
  r.end();
  return accountIdOf(chainId, p0);
}

export function genesisAccountIds(g: Genesis, reg: SuiteRegistry): { accountId: Bytes; balance: bigint }[] {
  const chainId = chainIdOf(g);
  return g.accounts.map((a) => ({ accountId: accountIdFromPolicyHex(chainId, a.policy, reg), balance: parseAmount(a.balance, 'account balance') }));
}

export function genesisValidators(g: Genesis, reg: SuiteRegistry): { operator: Bytes; consKey: Bytes; selfBond: bigint }[] {
  const chainId = chainIdOf(g);
  return g.validators.map((v) => {
    const consKey = fromHex(v.consKey);
    if (consKey.length !== CONS_KEY_LEN) throw new RangeError(`consKey: expected ${CONS_KEY_LEN} bytes, got ${consKey.length}`);
    return { operator: accountIdFromPolicyHex(chainId, v.operatorPolicy, reg), consKey, selfBond: parseAmount(v.selfBond, 'validator selfBond') };
  });
}

/** Σ balances + Σ self-bonds + reserve must equal genesisSupply. */
export function checkGenesisSupply(g: Genesis): void {
  const balances = g.accounts.reduce((s, a) => s + parseAmount(a.balance, 'account balance'), 0n);
  const bonds = g.validators.reduce((s, v) => s + parseAmount(v.selfBond, 'validator selfBond'), 0n);
  const total = balances + bonds + parseAmount(g.reserve, 'reserve');
  const supply = parseAmount(g.genesisSupply, 'genesisSupply');
  if (total !== supply) {
    throw new RangeError(`genesis supply mismatch: balances ${balances} + bonds ${bonds} + reserve ${g.reserve} = ${total}, genesisSupply ${supply}`);
  }
}

export interface GenesisValidatorAllocation {
  operator: string;
  consensusAddress: string;
  selfBond: bigint;
  votingPower: bigint;
  shareBps: bigint;
}

/**
 * Validates the deterministic, protocol-defined validator limits for a candidate genesis and
 * returns its derived power distribution. `shareBps` is informational only; no concentration
 * threshold is implied by the protocol. This deliberately does not change the genesis wire format.
 */
export function checkGenesisValidatorAllocations(g: Genesis, reg: SuiteRegistry): GenesisValidatorAllocation[] {
  const params = paramsFromJson(g.params);
  if (g.networkProfile === 'mainnet') {
    if (params.maxValidators > MAINNET_MAX_VALIDATORS) {
      throw new RangeError(`genesis.params.maxValidators: mainnet supports at most ${MAINNET_MAX_VALIDATORS}`);
    }
    const requiredBlockBytes = fullValidatorCertificateBlockBytes(params.maxValidators);
    if (params.maxBlockBytes < requiredBlockBytes) {
      throw new RangeError(`genesis.params.maxBlockBytes: ${params.maxBlockBytes} cannot fit the ${requiredBlockBytes}-byte full validator certificate block`);
    }
  }
  const accounts = genesisAccountIds(g, reg);
  const accountIds = new Set<string>();
  for (const { accountId } of accounts) {
    const id = hex(accountId);
    if (accountIds.has(id)) throw new RangeError(`genesis: duplicate account ${id}`);
    accountIds.add(id);
  }

  if (g.validators.length === 0) throw new RangeError('genesis: the active set is empty');
  if (g.validators.length > params.maxValidators) {
    throw new RangeError(`genesis: validator count ${g.validators.length} exceeds maxValidators ${params.maxValidators}`);
  }
  const seenOperators = new Set<string>();
  const seenKeys = new Set<string>();
  const entries = genesisValidators(g, reg).map(({ operator, consKey, selfBond }) => {
    const operatorId = hex(operator);
    const keyId = hex(consKey);
    if (seenOperators.has(operatorId)) throw new RangeError(`genesis: duplicate operator ${operatorId}`);
    if (seenKeys.has(keyId)) throw new RangeError(`genesis: duplicate consensus key of operator ${operatorId}`);
    if (!accountIds.has(operatorId)) throw new RangeError(`genesis: operator ${operatorId} has no genesis account`);
    if (selfBond < params.minSelfBond) {
      throw new RangeError(`genesis: self-bond ${selfBond} of operator ${operatorId} is below minSelfBond ${params.minSelfBond}`);
    }
    const votingPower = selfBond / params.powerReduction;
    if (votingPower === 0n) throw new RangeError(`genesis: self-bond of operator ${operatorId} has zero voting power`);
    if (votingPower > U64_MAX) throw new RangeError(`genesis: voting power of operator ${operatorId} exceeds u64`);
    seenOperators.add(operatorId);
    seenKeys.add(keyId);
    return { operator: operatorId, consensusAddress: hex(validatorAddress(consKey)), selfBond, votingPower };
  });
  const totalPower = entries.reduce((sum, v) => sum + v.votingPower, 0n);
  if (totalPower > U64_MAX) throw new RangeError('genesis: total active voting power exceeds u64');
  return entries
    .map((v) => ({ ...v, shareBps: v.votingPower * 10_000n / totalPower }))
    .sort((a, b) => a.votingPower === b.votingPower
      ? a.consensusAddress < b.consensusAddress ? -1 : a.consensusAddress > b.consensusAddress ? 1 : 0
      : a.votingPower > b.votingPower ? -1 : 1);
}

export { genesisValidatorQuorum, type GenesisValidatorQuorum } from './quorum.ts';

/** Earliest unbonding maturity arithmetic must fit the consensus u64 timestamp domain. */
export function checkGenesisMaturityHorizon(g: Genesis): void {
  const horizon = BigInt(g.genesisTimeMs) + paramsFromJson(g.params).unbondingMs;
  if (horizon > U64_MAX) throw new RangeError('genesis: genesisTimeMs + unbondingMs exceeds the u64 maturity timestamp range');
}
