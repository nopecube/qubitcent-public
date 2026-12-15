import { ascii, concat, equal, hex, U128_MAX, U64_MAX } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import { CTX, FORMAT_VERSION, MAGIC } from './constants.ts';
import type { ErrorCode } from './constants.ts';
import { consVerify, suiteVerify } from './crypto/suite-ops.ts';
import type { Suite, SuiteRegistry } from './crypto/suites.ts';
import type { CryptoBackend } from './crypto/types.ts';
import { QcError } from './errors.ts';
import { txFee, txWeight } from './fee.ts';
import type { WeightInput } from './fee.ts';
import type { ChainParams } from './params.ts';
import { accountIdOf, consKeyHash, consKeyPopMessage, policyEquals, policyHash, policyPopMessage } from './policy.ts';
import type { Policy } from './policy.ts';
import { validatorPower } from './state/state.ts';
import type { Account, LedgerState } from './state/state.ts';
import type { TxBody } from './tx/bodies.ts';
import { decodeTx, maxTxBytes, peekTxType } from './tx/codec.ts';
import type { DecodedTx } from './tx/types.ts';

/** Signature-check results keyed by `hex(wtx_id) + ':tx'` or `':pop'`; the oldest entry is evicted at `max`. */
export class SigCache {
  private readonly entries = new Map<string, 'OK' | ErrorCode>();
  private readonly max: number;

  constructor(max = 20000) {
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('SigCache max must be a positive integer');
    this.max = max;
  }

  get(key: string): 'OK' | ErrorCode | undefined {
    return this.entries.get(key);
  }

  set(key: string, v: 'OK' | ErrorCode): void {
    if (!this.entries.has(key) && this.entries.size >= this.max) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, v);
  }
}

export interface ValidationEnv {
  state: LedgerState;
  /** Height of the block the transaction would enter (the mempool passes last height + 1). */
  height: bigint;
  /** Actual block time when validating a transaction for execution; omitted for time-agnostic mempool checks. */
  timeMs?: bigint;
  chainId: Bytes;
  registry: SuiteRegistry;
  params: ChainParams;
  backend: CryptoBackend;
  sigCache?: SigCache;
}

export type ValidationResult =
  | {
      ok: true;
      tx: DecodedTx;
      policy: Policy;
      suite: Suite;
      fee: bigint;
      weight: bigint;
      /** fee plus the amount the body draws from the sender (transfer amount, self-bond, bond). */
      debit: bigint;
      /** True if the transaction creates at least one account. */
      recipientIsNew: boolean;
      newRecipientCount: number;
      verified: { a: true; b: true; pop: boolean };
    }
  | { ok: false; code: ErrorCode; step: number; message: string; tx?: DecodedTx };

const U32_MAX = 0xffffffff;

type Failure = Extract<ValidationResult, { ok: false }>;

const failure = (code: ErrorCode, step: number, message: string, tx?: DecodedTx): Failure =>
  tx === undefined ? { ok: false, code, step, message } : { ok: false, code, step, message, tx };

/** Steps 1-4: size, structural decode, magic/version/chain, known type. */
export function staticCheck(bytes: Bytes, registry: SuiteRegistry, chainId: Bytes, batchTransfers = true): { ok: true; tx: DecodedTx } | Failure {
  if (bytes.length > maxTxBytes(peekTxType(bytes), batchTransfers)) return failure('E_SIZE', 1, 'transaction exceeds the size limit');
  let tx: DecodedTx;
  try {
    tx = decodeTx(bytes, registry, batchTransfers);
  } catch (e) {
    if (e instanceof QcError) return failure(e.code, e.step, e.message);
    throw e;
  }
  const h = tx.header;
  if (!equal(h.magic, ascii(MAGIC))) return failure('E_CHAIN', 3, 'bad magic', tx);
  if (h.formatVersion !== FORMAT_VERSION) return failure('E_CHAIN', 3, 'unsupported format version', tx);
  if (!equal(h.chainId, chainId)) return failure('E_CHAIN', 3, 'wrong chain id', tx);
  if (tx.body.type === 'UNKNOWN') return failure('E_TYPE', 4, 'unknown transaction type', tx);
  return { ok: true, tx };
}

/** Step 7: the policy in force, or a failure. */
function policyInForce(account: Account, tx: DecodedTx, chainId: Bytes): Policy | string {
  const { header, witness } = tx;
  if (account.policy === null) {
    const p0 = witness.reveal;
    if (p0 === null) return 'account has no policy and the transaction reveals none';
    if (!equal(accountIdOf(chainId, p0), account.id)) return 'revealed policy does not match the account id';
    if (header.policyEpoch !== 0) return 'a revealed policy requires policy epoch 0';
    if (!equal(header.policyHash, policyHash(p0))) return 'policy hash does not match the revealed policy';
    return p0;
  }
  if (witness.reveal !== null) return 'account already has a policy; reveal not allowed';
  if (header.policyEpoch !== account.policyEpoch) return 'policy epoch does not match the account';
  if (!equal(header.policyHash, policyHash(account.policy))) return 'policy hash does not match the account policy';
  return account.policy;
}

/**
 * The amount the body draws from the sender's balance, on top of the fee.
 * Every type is listed and there is no default: a new body type fails to compile until
 * someone decides here whether it moves value out of the sender.
 */
function drawnAmount(body: TxBody): bigint {
  switch (body.type) {
    case 'TRANSFER_BATCH':
      return body.outputs.reduce((sum, output) => sum + output.amount, 0n);
    case 'TRANSFER':
    case 'VALIDATOR_BOND':
      return body.amount;
    case 'VALIDATOR_CREATE':
      return body.selfBond;
    case 'POLICY_ROTATE':
    case 'VALIDATOR_ROTATE_KEY':
    case 'VALIDATOR_UNBOND':
    case 'UNKNOWN':
      return 0n;
  }
}

/** A step-13 PoP to be verified once the type's E_BODY and E_OVERFLOW checks have passed. */
/** `epoch` is the epoch number signed in the PoP message; it is part of the cache key. */
interface PopCheck {
  epoch: number;
  verify: (env: ValidationEnv) => Promise<boolean>;
}

/** Step 13 type rules: a failure, a PoP to verify, or null when the type has no PoP. */
function bodyRules(env: ValidationEnv, tx: DecodedTx, policy: Policy): Failure | PopCheck | null {
  const { body, header } = tx;
  const { state, params, chainId } = env;
  const sender = header.accountId;
  const bad = (code: ErrorCode, message: string): Failure => failure(code, 13, message, tx);
  const consKeyUsed = (key: Bytes): boolean => state.consKeyOwners.has(hex(consKeyHash(key)));

  switch (body.type) {
    case 'TRANSFER_BATCH': {
      // E_BODY takes precedence over E_OVERFLOW across the entire batch.
      for (const { recipient, amount } of body.outputs) {
        if (amount === 0n) return bad('E_BODY', 'batch amount must be positive');
        if (equal(recipient, sender)) return bad('E_BODY', 'batch recipient cannot be sender');
      }
      // Step 2 already enforced strict ordering, so each balance is credited at most once.
      for (const { recipient, amount } of body.outputs) {
        if ((state.account(recipient)?.balance ?? 0n) + amount > U128_MAX) {
          return bad('E_OVERFLOW', 'recipient balance would exceed u128');
        }
      }
      return null;
    }
    case 'TRANSFER': {
      if (body.amount <= 0n) return bad('E_BODY', 'amount must be positive');
      if (!equal(body.recipient, sender)) {
        const balance = state.account(body.recipient)?.balance ?? 0n;
        if (balance + body.amount > U128_MAX) return bad('E_OVERFLOW', 'recipient balance would exceed u128');
      }
      return null;
    }
    case 'POLICY_ROTATE': {
      const next = body.newPolicy;
      if (policyEquals(next, policy)) return bad('E_BODY', 'new policy equals the current policy');
      // The PoP message carries epoch + 1 as a u32.
      if (header.policyEpoch >= U32_MAX) return bad('E_OVERFLOW', 'policy epoch is exhausted');
      // The new policy's suite is known: readPolicy only returns suites in the registry, and step 10 checked its status.
      const suite = env.registry.get(next.suiteId)!;
      const epoch = header.policyEpoch + 1;
      const msg = policyPopMessage(chainId, sender, policyHash(policy), policyHash(next), epoch);
      return {
        epoch,
        verify: (e) => suiteVerify(e.backend, suite, next.pkA, next.pkB, msg, CTX.pop, body.popSigA, body.popSigB).then((r) => r === 'OK'),
      };
    }
    case 'VALIDATOR_CREATE': {
      if (state.validator(sender) !== undefined) return bad('E_BODY', 'sender is already a validator operator');
      if (consKeyUsed(body.consKey)) return bad('E_BODY', 'consensus key was already used');
      if (body.selfBond < params.minSelfBond) return bad('E_BODY', 'self-bond is below the minimum');
      const msg = consKeyPopMessage(chainId, sender, body.consKey, 0);
      return { epoch: 0, verify: (e) => consVerify(e.backend, body.consKey, msg, CTX.pop, concat(body.popSigA, body.popSigB)) };
    }
    case 'VALIDATOR_BOND': {
      const v = state.validator(sender);
      if (v === undefined) return bad('E_BODY', 'sender is not a validator operator');
      if (v.tombstoned) return bad('E_BODY', 'validator is tombstoned');
      if (body.amount <= 0n) return bad('E_BODY', 'amount must be positive');
      if (v.bond + body.amount > U128_MAX) return bad('E_OVERFLOW', 'bond would exceed u128');
      return null;
    }
    case 'VALIDATOR_UNBOND': {
      const v = state.validator(sender);
      if (v === undefined) return bad('E_BODY', 'sender is not a validator operator');
      if (body.amount <= 0n) return bad('E_BODY', 'amount must be positive');
      if (body.amount > v.bond) return bad('E_BODY', 'amount exceeds the bond');
      if (validatorPower(v, params) > 0n && validatorPower(v, params, v.bond - body.amount) === 0n) {
        const otherCanVote = Array.from(state.validators.values()).some((other) => other !== v && validatorPower(other, params) > 0n);
        if (!otherCanVote) return bad('E_BODY', 'unbond would remove the last active validator');
      }
      if (env.timeMs !== undefined && env.timeMs + params.unbondingMs > U64_MAX) {
        return bad('E_OVERFLOW', 'unbonding maturity would exceed the u64 timestamp range');
      }
      return null;
    }
    case 'VALIDATOR_ROTATE_KEY': {
      const v = state.validator(sender);
      if (v === undefined) return bad('E_BODY', 'sender is not a validator operator');
      if (v.pendingKey !== null) return bad('E_BODY', 'a key rotation is already pending');
      if (consKeyUsed(body.consKey)) return bad('E_BODY', 'consensus key was already used');
      if (v.keyEpoch >= U32_MAX) return bad('E_OVERFLOW', 'key epoch is exhausted');
      if (env.height + 2n > U64_MAX) return bad('E_OVERFLOW', 'key activation height would exceed u64');
      const epoch = v.keyEpoch + 1;
      const msg = consKeyPopMessage(chainId, sender, body.consKey, epoch);
      return { epoch, verify: (e) => consVerify(e.backend, body.consKey, msg, CTX.pop, concat(body.popSigA, body.popSigB)) };
    }
    case 'UNKNOWN':
      // staticCheck rejected unknown types at step 4.
      return bad('E_TYPE', 'unknown transaction type');
  }
}

/**
 * The 13 deterministic validation steps; the first failing step's code is returned. A
 * `CryptoBackendError` is not a validation result: it propagates unchanged and nothing is cached
 * for the verification that raised it.
 */
export async function validateTx(env: ValidationEnv, bytes: Bytes): Promise<ValidationResult> {
  const { state, height, chainId, registry, params, sigCache } = env;
  const checked = staticCheck(bytes, registry, chainId, params.batchTransfers === 1);
  if (!checked.ok) return checked;
  const tx = checked.tx;
  const { header, body, witness } = tx;
  const fail = (code: ErrorCode, step: number, message: string): Failure => failure(code, step, message, tx);

  // 5. expiry
  if (header.expiryHeight < height || header.expiryHeight > height + params.expiryMaxAhead) {
    return fail('E_EXPIRED', 5, 'expiry height outside the allowed window');
  }
  // 6. sender account
  const sender = header.accountId;
  const account = state.account(sender);
  if (account === undefined) return fail('E_NOACCT', 6, 'sender account does not exist');
  // 7. policy
  const p = policyInForce(account, tx, chainId);
  if (typeof p === 'string') return fail('E_POLICY', 7, p);
  const policy = p;
  // 8. sequence
  if (header.sequence !== account.sequence) return fail('E_SEQ', 8, 'sequence does not match the account');
  if (account.sequence === U64_MAX) return fail('E_SEQ', 8, 'sequence is exhausted');
  // 9. fee and balance
  // The witness suite is registered: decoding would have failed otherwise.
  const witnessSuite = registry.get(witness.suiteId)!;
  const isNew = (id: Bytes) => state.account(id) === undefined;
  const newRecipientCount = body.type === 'TRANSFER_BATCH'
    ? body.outputs.filter(({ recipient }) => isNew(recipient)).length
    : Number(body.type === 'TRANSFER' && isNew(body.recipient));
  const recipientIsNew = newRecipientCount > 0;
  const weightInput: WeightInput = { bytes: bytes.length, suite: witnessSuite, body, sender, recipientIsNew, newRecipientCount };
  const weight = txWeight(params, weightInput);
  const fee = txFee(params, weightInput);
  if (header.maxFee < fee) return fail('E_FEE', 9, 'max fee is below the fee');
  const debit = fee + drawnAmount(body);
  if (body.type === 'TRANSFER_BATCH' && debit > U128_MAX) return fail('E_OVERFLOW', 9, 'batch debit exceeds u128');
  if (state.globals.feePool + fee > U128_MAX) return fail('E_OVERFLOW', 9, 'fee pool exceeds u128');
  if (account.balance < debit) return fail('E_BALANCE', 9, 'balance is below fee plus drawn amount');
  // 10. suite
  if (witness.suiteId !== policy.suiteId) return fail('E_SUITE', 10, 'witness suite differs from the policy suite');
  if (registry.statusAt(witness.suiteId, height) === 'UNKNOWN') return fail('E_SUITE', 10, 'suite is not available at this height');
  if (body.type === 'POLICY_ROTATE' && registry.statusAt(body.newPolicy.suiteId, height) !== 'ACTIVE') {
    return fail('E_SUITE', 10, 'rotation target suite is not active');
  }
  // 11-12. signatures (a cached result skips verification; a backend error is never cached)
  const txKey = `${hex(tx.wtxId)}:tx`;
  let sig = sigCache?.get(txKey);
  if (sig === undefined) {
    const r = await suiteVerify(env.backend, witnessSuite, policy.pkA, policy.pkB, tx.m, CTX.tx, witness.sigA, witness.sigB);
    sigCache?.set(txKey, r);
    sig = r;
  }
  if (sig === 'E_SIG_A') return fail('E_SIG_A', 11, 'signature A is invalid');
  if (sig === 'E_SIG_B') return fail('E_SIG_B', 12, 'signature B is invalid');
  if (sig !== 'OK') throw new RangeError(`unexpected signature cache value: ${sig}`);
  // 13. body rules, overflow, proof of possession
  const rules = bodyRules(env, tx, policy);
  if (rules !== null && 'ok' in rules) return rules;
  let pop = false;
  if (rules !== null) {
    // The key carries the signed epoch: the PoP result must be a pure function of its key.
    const popKey = `${hex(tx.wtxId)}:pop:${rules.epoch}`;
    let res = sigCache?.get(popKey);
    if (res === undefined) {
      res = (await rules.verify(env)) ? 'OK' : 'E_POP';
      sigCache?.set(popKey, res);
    }
    if (res !== 'OK') return fail('E_POP', 13, 'invalid proof of possession');
    pop = true;
  }
  return { ok: true, tx, policy, suite: witnessSuite, fee, weight, debit, recipientIsNew, newRecipientCount, verified: { a: true, b: true, pop } };
}
