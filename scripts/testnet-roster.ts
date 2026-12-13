import { readFile } from 'node:fs/promises';
import { assembleTestnetGenesis, inspectTestnetGenesis, reviewTestnetRoster } from '../packages/node/src/trust/testnet-roster.ts';

const usage = `Usage:
  node scripts/testnet-roster.ts <testnet-allocation.json> --assemble
  node scripts/testnet-roster.ts <genesis.json> --inspect
  node scripts/testnet-roster.ts <genesis.json> <testnet-operators.json> [--campaign] [--previous-chain-id <hex>]

Offline testnet/tqc planning only. Inspect writes a blank, chain-bound roster to stdout.
Campaign mode requires 64 validators. No result authorizes launch. See docs/testnet-operators.md.`;

const [genesis, roster, ...args] = process.argv.slice(2);
const inspect = roster === '--inspect';
const assemble = roster === '--assemble';
let previousChainId: string | undefined;
let campaign = false;
let invalid = !genesis || genesis.startsWith('-') || !roster || (inspect || assemble ? args.length !== 0 : roster.startsWith('-'));
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--campaign' && !campaign) campaign = true;
  else if (args[i] === '--previous-chain-id' && previousChainId === undefined && args[i + 1] && !args[i + 1]!.startsWith('-')) {
    previousChainId = args[++i]!;
  } else invalid = true;
}

async function read(path: string) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

if (invalid) {
  process.stderr.write(usage + '\n');
  process.exitCode = (genesis === '--help' || genesis === '-h') && !roster ? 0 : 2;
} else {
  try {
    const text = await read(genesis!);
    const report = assemble ? await assembleTestnetGenesis(text)
      : inspect ? await inspectTestnetGenesis(text)
      : await reviewTestnetRoster(text, await read(roster!), { campaign, previousChainId });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if ('result' in report && report.result === 'blocked') process.exitCode = 3;
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'invalid JSON' : (error as Error).message;
    process.stderr.write('Testnet roster check failed: ' + reason + '\n');
    process.exitCode = 1;
  }
}
