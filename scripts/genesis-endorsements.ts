import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseGenesis } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { rejectDuplicateNames, verifyGenesisEndorsements } from '../packages/node/src/trust/genesis-endorsements.ts';

export { GENESIS_ENDORSEMENT_CONTEXT, genesisEndorsementMessage, verifyGenesisEndorsements } from '../packages/node/src/trust/genesis-endorsements.ts';
export type { GenesisEndorsementReport } from '../packages/node/src/trust/genesis-endorsements.ts';

async function main(args: string[]): Promise<void> {
  if (args.length !== 2 || args.some((a) => a === '--help' || a === '-h')) {
    process.stderr.write('Usage: node scripts/genesis-endorsements.ts <mainnet-genesis.json> <endorsements.json>\n');
    process.exitCode = args.some((a) => a === '--help' || a === '-h') ? 0 : 2;
    return;
  }
  const genesis = parseGenesis(await readFile(args[0]!, 'utf8'));
  const envelopeText = await readFile(args[1]!, 'utf8');
  const envelope: unknown = JSON.parse(envelopeText);
  rejectDuplicateNames(envelopeText);
  const report = await verifyGenesisEndorsements(genesis, envelope, createOpensslBackend());
  process.stdout.write(`${JSON.stringify({
    result: 'endorsements-verified',
    chainId: report.chainId,
    representedVotingPower: report.representedVotingPower.toString(),
    totalVotingPower: report.totalVotingPower.toString(),
    representedShareBps: report.representedShareBps.toString(),
    signers: report.signers.map((s) => ({ consensusAddress: s.consensusAddress, votingPower: s.votingPower.toString() })),
    note: 'Cryptographic signatures only; this report does not establish identity independence, governance approval, or launch authorization.',
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`genesis endorsement verification failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
