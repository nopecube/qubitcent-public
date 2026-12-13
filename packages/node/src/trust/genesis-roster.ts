import { checkGenesisValidatorAllocations, hex, registryForProfile, validatorAddress } from '@qubitcent/core';
import type { Genesis } from '@qubitcent/core';

export const GENESIS_ROSTER_COLUMNS = [
  'operator_label', 'public_identity', 'control_group', 'failure_domain', 'operator_policy_hex',
  'consensus_public_key_hex', 'consensus_address_hex', 'identity_evidence_reference', 'review_status',
] as const;

type RosterColumn = typeof GENESIS_ROSTER_COLUMNS[number];
type RosterRow = Record<RosterColumn, string>;

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; }
        else { quoted = false; closedQuote = true; }
      } else field += ch;
    } else if (ch === '"') {
      if (field.length !== 0) throw new TypeError('roster CSV: quote must begin a field');
      quoted = true;
    } else if (ch === ',') {
      row.push(field); field = '';
      closedQuote = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((part) => part.length > 0)) rows.push(row);
      row = [];
      closedQuote = false;
    } else {
      if (closedQuote) throw new TypeError('roster CSV: unexpected text after closing quote');
      field += ch;
    }
  }
  if (quoted) throw new TypeError('roster CSV: unterminated quoted field');
  row.push(field);
  if (row.some((part) => part.length > 0)) rows.push(row);
  return rows;
}

function readRoster(text: string): RosterRow[] {
  const records = parseCsv(text.replace(/^\uFEFF/, ''));
  const header = records.shift();
  if (!header || header.length !== GENESIS_ROSTER_COLUMNS.length || header.some((column, i) => column !== GENESIS_ROSTER_COLUMNS[i])) {
    throw new TypeError(`roster CSV: expected exact header: ${GENESIS_ROSTER_COLUMNS.join(',')}`);
  }
  return records.map((values, index) => {
    if (values.length !== GENESIS_ROSTER_COLUMNS.length) throw new TypeError(`roster CSV row ${index + 2}: expected ${GENESIS_ROSTER_COLUMNS.length} columns`);
    return Object.fromEntries(GENESIS_ROSTER_COLUMNS.map((column, i) => [column, values[i]!.trim()])) as RosterRow;
  });
}

export interface GenesisRosterValidator {
  consensusAddress: string;
  votingPower: bigint;
  controlGroup: string;
  failureDomain: string;
  operatorLabel: string;
  publicIdentity: string;
}

export interface GenesisRosterGroup {
  name: string;
  validatorKeys: number;
  votingPower: bigint;
  shareBps: bigint;
}

export interface GenesisRosterReview {
  validators: GenesisRosterValidator[];
  controlGroups: GenesisRosterGroup[];
  failureDomains: GenesisRosterGroup[];
  note: string;
}

function decodeHex(value: string): Uint8Array {
  return Uint8Array.from(value.match(/../g)!.map((byte) => Number.parseInt(byte, 16)));
}

function aggregate(rows: GenesisRosterValidator[], field: 'controlGroup' | 'failureDomain', total: bigint): GenesisRosterGroup[] {
  const groups = new Map<string, { validatorKeys: number; votingPower: bigint }>();
  for (const row of rows) {
    const current = groups.get(row[field]) ?? { validatorKeys: 0, votingPower: 0n };
    current.validatorKeys += 1;
    current.votingPower += row.votingPower;
    groups.set(row[field], current);
  }
  return [...groups].map(([name, group]) => ({ ...group, name, shareBps: group.votingPower * 10_000n / total }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Cross-checks an operator-owned, off-chain roster against the exact candidate validator entries. */
export function reviewGenesisOperatorRoster(genesis: Genesis, csvText: string, options: { requireReviewedEvidence?: boolean } = {}): GenesisRosterReview {
  if (genesis.networkProfile !== 'mainnet' || genesis.addressHrp !== 'qc') throw new TypeError('roster review requires a mainnet candidate with qc address HRP');
  const candidate = checkGenesisValidatorAllocations(genesis, registryForProfile('mainnet'));
  const sourceByAddress = new Map<string, Genesis['validators'][number]>();
  for (const source of genesis.validators) {
    const address = hex(validatorAddress(decodeHex(source.consKey)));
    if (sourceByAddress.has(address)) throw new RangeError(`candidate contains duplicate validator address ${address}`);
    sourceByAddress.set(address, source);
  }
  const byAddress = new Map(candidate.map((validator) => [validator.consensusAddress, { validator, source: sourceByAddress.get(validator.consensusAddress)! }]));
  const rows = readRoster(csvText);
  const seen = new Set<string>();
  const reviewed: GenesisRosterValidator[] = [];
  for (const [index, row] of rows.entries()) {
    const line = index + 2;
    for (const required of ['operator_label', 'public_identity', 'control_group', 'failure_domain', 'operator_policy_hex', 'consensus_public_key_hex', 'consensus_address_hex', 'review_status'] as const) {
      if (!row[required]) throw new TypeError(`roster CSV row ${line}: ${required} must not be empty`);
    }
    if (options.requireReviewedEvidence) {
      if (row.review_status !== 'reviewed') throw new TypeError(`roster CSV row ${line}: review_status must be reviewed for preflight`);
      if (!row.identity_evidence_reference) throw new TypeError(`roster CSV row ${line}: identity_evidence_reference must not be empty for preflight`);
    }
    if (!/^[0-9a-f]{40}$/.test(row.consensus_address_hex)) throw new TypeError(`roster CSV row ${line}: consensus_address_hex must be 40 lowercase hex characters`);
    if (!/^(?:[0-9a-f]{2})+$/.test(row.operator_policy_hex)) throw new TypeError(`roster CSV row ${line}: operator_policy_hex must be lowercase byte-aligned hex`);
    if (!/^(?:[0-9a-f]{2})+$/.test(row.consensus_public_key_hex)) throw new TypeError(`roster CSV row ${line}: consensus_public_key_hex must be lowercase byte-aligned hex`);
    const address = row.consensus_address_hex;
    if (seen.has(address)) throw new RangeError(`roster CSV row ${line}: duplicate validator address ${address}`);
    const registered = byAddress.get(address);
    if (!registered) throw new RangeError(`roster CSV row ${line}: unregistered validator address ${address}`);
    if (row.consensus_public_key_hex !== registered.source.consKey) throw new RangeError(`roster CSV row ${line}: consensus key does not match candidate validator ${address}`);
    if (row.operator_policy_hex !== registered.source.operatorPolicy) throw new RangeError(`roster CSV row ${line}: operator policy does not match candidate validator ${address}`);
    seen.add(address);
    reviewed.push({
      consensusAddress: address,
      votingPower: registered.validator.votingPower,
      controlGroup: row.control_group,
      failureDomain: row.failure_domain,
      operatorLabel: row.operator_label,
      publicIdentity: row.public_identity,
    });
  }
  const missing = [...byAddress.keys()].filter((address) => !seen.has(address));
  if (missing.length > 0) throw new RangeError(`roster CSV: missing validator addresses: ${missing.sort().join(', ')}`);
  const total = candidate.reduce((sum, validator) => sum + validator.votingPower, 0n);
  return {
    validators: reviewed.sort((a, b) => a.consensusAddress < b.consensusAddress ? -1 : a.consensusAddress > b.consensusAddress ? 1 : 0),
    controlGroups: aggregate(reviewed, 'controlGroup', total),
    failureDomains: aggregate(reviewed, 'failureDomain', total),
    note: 'Control groups and failure domains are operator-declared labels; this report does not verify identity or independence.',
  };
}
