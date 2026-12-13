import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_PARAMS,
  chainIdOf,
  consKeyOf,
  consSign,
  encodePolicy,
  hex,
  paramsToJson,
  validatorAddress,
} from '@qubitcent/core';
import type { Genesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { genesisEndorsementMessage, GENESIS_ENDORSEMENT_CONTEXT, verifyGenesisEndorsements } from '../../../scripts/genesis-endorsements.ts';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';

const makeCandidate = async (): Promise<{ genesis: Genesis; consKey: Uint8Array; signer: Awaited<ReturnType<typeof getFixture>>['cons'][number] }> => {
  const fixture = await getFixture();
  const signer = fixture.cons[0]!;
  const consKey = consKeyOf(signer);
  const operatorPolicy = encodePolicy(policyOf(fixture.alice));
  return {
    signer,
    consKey,
    genesis: {
      chainName: 'qubitcent-endorsement-test',
      networkProfile: 'mainnet',
      addressHrp: 'qc',
      genesisTimeMs: 1_800_000_000_000,
      params: paramsToJson(DEFAULT_PARAMS),
      genesisSupply: '1000000000000',
      reserve: '0',
      accounts: [{ policy: hex(operatorPolicy), balance: '0' }],
      validators: [{ operatorPolicy: hex(operatorPolicy), consKey: hex(consKey), selfBond: '1000000000000' }],
    },
  };
};

test('public endorsement verifies exact candidate hash and reports represented validator power', async () => {
  const { genesis, consKey, signer } = await makeCandidate();
  const chainId = chainIdOf(genesis);
  const address = validatorAddress(consKey);
  const signature = await consSign(createOpensslBackend(), signer, genesisEndorsementMessage(chainId, address), GENESIS_ENDORSEMENT_CONTEXT);
  const report = await verifyGenesisEndorsements(genesis, {
    schema: 'qubitcent-genesis-endorsements/1',
    chainId: hex(chainId),
    endorsements: [{ consensusAddress: hex(address), signature: hex(signature) }],
  }, createOpensslBackend());
  assert.equal(report.chainId, hex(chainId));
  assert.equal(report.representedVotingPower, 10_000n);
  assert.equal(report.totalVotingPower, 10_000n);
  assert.equal(report.representedShareBps, 10_000n);
});

test('endorsement rejects a candidate hash mismatch and duplicate signer entries', async () => {
  const { genesis, consKey, signer } = await makeCandidate();
  const chainId = chainIdOf(genesis);
  const addressBytes = validatorAddress(consKey);
  const entry = {
    consensusAddress: hex(addressBytes),
    signature: hex(await consSign(createOpensslBackend(), signer, genesisEndorsementMessage(chainId, addressBytes), GENESIS_ENDORSEMENT_CONTEXT)),
  };
  const envelope = { schema: 'qubitcent-genesis-endorsements/1', chainId: hex(chainId), endorsements: [entry] };
  await assert.rejects(
    () => verifyGenesisEndorsements({ ...genesis, chainName: `${genesis.chainName}-changed` }, envelope, createOpensslBackend()),
    /chainId does not match/,
  );
  await assert.rejects(
    () => verifyGenesisEndorsements(genesis, { ...envelope, endorsements: [entry, entry] }, createOpensslBackend()),
    /duplicate consensus address/,
  );
});
