// The confirmation view a wallet shows before signing, decoded from the bytes of M.
import { encodeAddressB } from './bech32m.ts';
import { decodeMessageB } from './decode.ts';
import type { SuiteLengths } from './decode.ts';

export interface NetworkInfo {
  chainIdHex: string;
  name: string;
  hrp: string;
  /** Provide the profile's suite table when it supports suites beyond QC-SUITE-1. */
  suites?: ReadonlyMap<number, SuiteLengths>;
}

export interface ConfirmationView {
  network: string;
  typeName: string;
  recipient?: string;
  amount?: string;
  /** Present together for TRANSFER_BATCH. Amounts are decimal strings in atomic units. */
  outputs?: { recipient: string; amount: string }[];
  total?: string;
  accountIdHex?: string;
  sequence?: string;
  txIdHex?: string;
  maxFee: string;
  expiryHeight: string;
  /** First 8 bytes of tx_id as hex in four groups of four characters. */
  digest: string;
}

export type ConfirmationResult = ConfirmationView | { error: 'WRONG_NETWORK' | 'E_SIZE' | 'E_DECODE' | 'E_CHAIN' | 'E_TYPE' | 'E_BODY' | 'E_OVERFLOW' };

const BASE_SUITE: ReadonlyMap<number, SuiteLengths> = new Map([[1, { policyLen: 2002, sigPackageLen: 19535 }]]);

const address = (hrp: string, hex: string): string =>
  encodeAddressB(hrp, Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16)));

/** `bytes` is M or the whole wire encoding; only M (header and body) is read. */
export function confirmationView(bytes: Uint8Array, network: NetworkInfo): ConfirmationResult {
  const decoded = decodeMessageB(bytes, network.chainIdHex, network.suites ?? BASE_SUITE);
  if ('error' in decoded) return decoded;
  const { typeName, maxFee, expiryHeight, txIdHex, body } = decoded.fields;
  const view: ConfirmationView = {
    network: network.name,
    typeName,
    maxFee,
    expiryHeight,
    digest: [0, 4, 8, 12].map((i) => txIdHex.slice(i, i + 4)).join(' '),
  };
  if (typeName === 'TRANSFER_BATCH') {
    const { accountIdHex, sequence } = decoded.fields;
    const outputs = [];
    let total = 0n;
    for (let i = 0; i < Number(body.count); i++) {
      const recipient = body['recipient' + i];
      const amount = body['amount' + i];
      if (recipient === accountIdHex || amount === '0') return { error: 'E_BODY' };
      total += BigInt(amount);
      if (total >= (1n << 128n)) return { error: 'E_OVERFLOW' };
      outputs.push({ recipient: address(network.hrp, recipient), amount });
    }
    return { ...view, outputs, total: total.toString(), accountIdHex, sequence, txIdHex };
  }
  if (typeName === 'TRANSFER') {
    view.accountIdHex = decoded.fields.accountIdHex;
    view.sequence = decoded.fields.sequence;
    view.txIdHex = txIdHex;
  }
  const amount = body.amount ?? body.selfBond;
  if (amount !== undefined) view.amount = amount;
  if (body.recipient !== undefined) view.recipient = address(network.hrp, body.recipient);
  return view;
}
