// Light-client test chain (Task 15): six really signed blocks over seven validators V1..V7, whose headers all
// carry the root of one fixed ledger state. Test code without test-runner calls: later tasks serve it from a
// fake RPC. The signatures come from the fixture cache (fixtures.ts, LIGHT_* layout).
import { hex } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { headerHash } from '../src/consensus/codec.ts';
import { BLOCK_ID_FLAG } from '../src/consensus/types.ts';
import type { CommitSig } from '../src/consensus/types.ts';
import type { LightBlock } from '../src/consensus/validate-block.ts';
import { consKeyOf } from '../src/crypto/suite-ops.ts';
import type { SuiteKeys } from '../src/crypto/suites.ts';
import { validatorAddress } from '../src/policy.ts';
import { appHashOf } from '../src/state/apphash.ts';
import type { LedgerState } from '../src/state/state.ts';
import { LIGHT_SIGNERS, getFixture, lightHeaders, lightPrecommitTime, lightSets, lightStateOf } from './fixtures.ts';

export interface LightChain {
  chainId: Bytes;
  /**
   * blocks[h - 1] is the light block of height h (1..6). Sets: S1 at 1-2, S2 at 3-4, S3 at 5-6; each commit
   * has three COMMIT entries and one ABSENT entry, in set order (see LIGHT_SET_MEMBERS and LIGHT_SIGNERS).
   */
  blocks: LightBlock[];
  /** The ledger state whose appHashOf is every header's appHash; accountProof(state, id) verifies against it. */
  state: LedgerState;
  /** Keys of the `revealed` account: its policy is set in the state. */
  revealed: SuiteKeys;
  /** Keys of the `unrevealed` account: no policy in the state, id = accountIdOf(chainId, P0 of these keys). */
  unrevealed: SuiteKeys;
}

/** The light chain's fixed state for `chainId`, built from the fixture keys (revealed = alice, unrevealed = bob). */
export const lightChainState = async (chainId: Bytes): Promise<LedgerState> => {
  const f = await getFixture();
  return lightStateOf(chainId, f.alice, f.bob);
};

/** Builds fresh block objects on every call, so a test may change its copy freely. */
export const buildLightChain = async (): Promise<LightChain> => {
  const f = await getFixture();
  const state = await lightChainState(f.chainId);
  const headers = lightHeaders(f.chainId, f.lightVals, appHashOf(state));
  const sets = lightSets(f.lightVals);
  const keyIndex = new Map(f.lightVals.map((k, i) => [hex(validatorAddress(consKeyOf(k))), i]));
  const blocks = headers.map((header, i): LightBlock => {
    const { validators, next } = sets[i]!;
    const signers = LIGHT_SIGNERS[i]!;
    const signatures = validators.validators.map((v): CommitSig => {
      const k = keyIndex.get(hex(v.address))!;
      const j = signers.indexOf(k);
      if (j < 0) return { flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: new Uint8Array(20), timestampMs: 0n, signature: null };
      return {
        flag: BLOCK_ID_FLAG.COMMIT,
        validatorAddress: v.address,
        timestampMs: lightPrecommitTime(header.height, k),
        signature: f.lightPrecommits[i]![j]!,
      };
    });
    return {
      header,
      commit: { height: header.height, round: 0, blockId: headerHash(header), signatures },
      validators,
      nextValidators: next,
    };
  });
  return { chainId: f.chainId, blocks, state, revealed: f.alice, unrevealed: f.bob };
};
