import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PARAMS, chainIdOf, consKeyOf, consSign, encodePolicy, hex, paramsToJson, validatorAddress, QC_SUITE_1 } from '@qubitcent/core';
import type { Genesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { genesisEndorsementMessage, GENESIS_ENDORSEMENT_CONTEXT } from '../../../scripts/genesis-endorsements.ts';
import { getFixture } from '../../core/test/fixtures.ts';

test('preflight reports signed quorum after every single declared group loss and blocks concentrated control', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qubitcent-genesis-preflight-'));
  try {
    const fixture = await getFixture();
    const keys = fixture.cons.map((signer) => ({ signer, key: consKeyOf(signer) }));
    const policies = [41, 42, 43, 44].map((seed) => ({ suiteId: QC_SUITE_1.id, pkA: new Uint8Array(1952).fill(seed), pkB: new Uint8Array(48).fill(seed) }));
    const validators = keys.map(({ key }, i) => ({ operatorPolicy: hex(encodePolicy(policies[i]!)), consKey: hex(key), selfBond: '1000000000000' }));
    const genesis: Genesis = {
      chainName: 'preflight-regression', networkProfile: 'mainnet', addressHrp: 'qc', genesisTimeMs: 1_800_000_000_000,
      params: paramsToJson(DEFAULT_PARAMS), genesisSupply: '4000000000000', reserve: '0',
      accounts: policies.map((policy) => ({ policy: hex(encodePolicy(policy)), balance: '0' })), validators,
    };
    const genesisPath = join(dir, 'genesis.json');
    const rosterPath = join(dir, 'roster.csv');
    const endorsementPath = join(dir, 'endorsements.json');
    await writeFile(genesisPath, JSON.stringify(genesis));
    const header = 'operator_label,public_identity,control_group,failure_domain,operator_policy_hex,consensus_public_key_hex,consensus_address_hex,identity_evidence_reference,review_status';
    const addresses = keys.map(({ key }) => hex(validatorAddress(key)));
    const makeRoster = (groups: string[], domains = ['site-0', 'site-1', 'site-2', 'site-3']) => [header, ...validators.map((validator, i) => [
      `op-${i}`, `identity-${i}`, groups[i], domains[i], validator.operatorPolicy, validator.consKey, addresses[i], 'private-reference-value', 'reviewed',
    ].join(','))].join('\n');
    await writeFile(rosterPath, makeRoster(['a', 'b', 'c', 'd']));
    const chainId = chainIdOf(genesis);
    const signatures = await Promise.all(keys.map(async ({ signer, key }) => ({
      consensusAddress: hex(validatorAddress(key)),
      signature: hex(await consSign(createOpensslBackend(), signer, genesisEndorsementMessage(chainId, validatorAddress(key)), GENESIS_ENDORSEMENT_CONTEXT)),
    })));
    const run = (signed: number, groups: string[]) => {
      return (async () => {
        await writeFile(rosterPath, makeRoster(groups));
        await writeFile(endorsementPath, JSON.stringify({ schema: 'qubitcent-genesis-endorsements/1', chainId: hex(chainId), endorsements: signatures.slice(0, signed) }));
        return spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--preflight', '--roster', rosterPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
      })();
    };
    const balanced = await run(4, ['a', 'b', 'c', 'd']);
    assert.equal(balanced.status, 0, balanced.stderr);
    const balancedReport = JSON.parse(balanced.stdout) as { preflight: { technicalReadiness: boolean; quorum: { signedParticipationSufficient: boolean; resilientToEverySingleDeclaredGroupLoss: boolean; controlGroups: { remainingSignedPower: string; sufficient: boolean }[] } } };
    assert.equal(balancedReport.preflight.technicalReadiness, true);
    assert.equal(balancedReport.preflight.quorum.signedParticipationSufficient, true);
    assert.equal(balancedReport.preflight.quorum.resilientToEverySingleDeclaredGroupLoss, true);
    assert.ok(balancedReport.preflight.quorum.controlGroups.every((group) => group.sufficient));
    assert.doesNotMatch(balanced.stdout, /private-reference-value/);

    const unchecked = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
    assert.equal(unchecked.status, 2, 'an endorsement path must never be silently ignored');

    const concentrated = await run(4, ['a', 'a', 'b', 'b']);
    assert.equal(concentrated.status, 3, concentrated.stderr);
    const concentratedReport = JSON.parse(concentrated.stdout) as { preflight: { technicalReadiness: boolean; quorum: { controlGroups: { votingPower: string; sufficient: boolean }[] } } };
    assert.equal(concentratedReport.preflight.technicalReadiness, false);
    assert.deepEqual(concentratedReport.preflight.quorum.controlGroups.map(({ votingPower, sufficient }) => [votingPower, sufficient]), [['20000', false], ['20000', false]]);

    await writeFile(rosterPath, makeRoster(['a', 'b', 'c', 'd'], ['site-a', 'site-a', 'site-b', 'site-b']));
    await writeFile(endorsementPath, JSON.stringify({ schema: 'qubitcent-genesis-endorsements/1', chainId: hex(chainId), endorsements: signatures }));
    const domainConcentrated = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--preflight', '--roster', rosterPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
    assert.equal(domainConcentrated.status, 3, domainConcentrated.stderr);
    const domainReport = JSON.parse(domainConcentrated.stdout) as { preflight: { technicalReadiness: boolean; quorum: { failureDomains: { votingPower: string; sufficient: boolean }[] } } };
    assert.equal(domainReport.preflight.technicalReadiness, false);
    assert.deepEqual(domainReport.preflight.quorum.failureDomains.map(({ votingPower, sufficient }) => [votingPower, sufficient]), [['20000', false], ['20000', false]]);

    const insufficient = await run(2, ['a', 'b', 'c', 'd']);
    assert.equal(insufficient.status, 3, insufficient.stderr);
    const insufficientReport = JSON.parse(insufficient.stdout) as { preflight: { technicalReadiness: boolean; quorum: { signedPower: string; minimumCommitPower: string; signedParticipationSufficient: boolean } } };
    assert.equal(insufficientReport.preflight.technicalReadiness, false);
    assert.equal(insufficientReport.preflight.quorum.signedPower, '20000');
    assert.equal(insufficientReport.preflight.quorum.minimumCommitPower, '26667');
    assert.equal(insufficientReport.preflight.quorum.signedParticipationSufficient, false);

    await writeFile(rosterPath, makeRoster(['a', 'b', 'c', 'd']).replace('private-reference-value', ''));
    const missingEvidence = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--preflight', '--roster', rosterPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
    assert.notEqual(missingEvidence.status, 0);
    assert.match(missingEvidence.stderr, /identity_evidence_reference must not be empty/);
    await writeFile(rosterPath, makeRoster(['a', 'b', 'c', 'd']).replace(',reviewed', ',unreviewed'));
    const unreviewed = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--preflight', '--roster', rosterPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
    assert.notEqual(unreviewed.status, 0);
    assert.match(unreviewed.stderr, /review_status must be reviewed/);
    await writeFile(rosterPath, makeRoster(['a', 'b', 'c', 'd']));
    await writeFile(endorsementPath, `{"schema":"qubitcent-genesis-endorsements/1","schema":"qubitcent-genesis-endorsements/1","chainId":"${hex(chainId)}","endorsements":[]}`);
    const duplicate = spawnSync(process.execPath, [resolve('scripts/genesis-review.ts'), genesisPath, '--preflight', '--roster', rosterPath, '--endorsements', endorsementPath], { encoding: 'utf8' });
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate JSON property/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
