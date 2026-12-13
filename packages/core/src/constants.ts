export const TX_TYPE = {
  TRANSFER: 0x0001,
  POLICY_ROTATE: 0x0002,
  TRANSFER_BATCH: 0x0003,
  VALIDATOR_CREATE: 0x0010,
  VALIDATOR_BOND: 0x0011,
  VALIDATOR_UNBOND: 0x0012,
  VALIDATOR_ROTATE_KEY: 0x0013,
} as const;

/** Signature context strings (convert with ascii()). */
export const CTX = {
  tx: 'qubitcent/tx/1',
  pop: 'qubitcent/pop/1',
  cons: 'qubitcent/cons/1',
  msg: 'qubitcent/msg/1',
  rel: 'qubitcent/rel/1',
} as const;

/** Hash domain-separation tags (convert with ascii()). */
export const TAG = {
  policy: 'qubitcent/policy/1',
  acct: 'qubitcent/acct/1',
  txid: 'qubitcent/txid/1',
  wtxid: 'qubitcent/wtxid/1',
  conskey: 'qubitcent/conskey/1',
} as const;

/**
 * Error codes in validation-step order (steps 1-13; steps 9 and 13 carry several codes).
 */
export const ERROR_CODES = [
  'E_SIZE', // 1
  'E_DECODE', // 2
  'E_CHAIN', // 3
  'E_TYPE', // 4
  'E_EXPIRED', // 5
  'E_NOACCT', // 6
  'E_POLICY', // 7
  'E_SEQ', // 8
  'E_FEE', // 9
  'E_BALANCE', // 9
  'E_SUITE', // 10
  'E_SIG_A', // 11
  'E_SIG_B', // 12
  'E_BODY', // 13
  'E_OVERFLOW', // 13
  'E_POP', // 13
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const MAGIC = 'QCT1';
export const FORMAT_VERSION = 1;
export const HEADER_LEN = 192;
export const MAX_TRANSFER_BYTES = 24576;
export const MAX_BATCH_OUTPUTS = 32;
export const MAX_OTHER_BYTES = 49152;
