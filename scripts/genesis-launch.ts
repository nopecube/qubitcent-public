import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseGenesis, registryForProfile } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { QubitcentApp } from '@qubitcent/node';
import { reviewLaunch } from '../packages/node/src/trust/launch.ts';

const [home, flag, ...extra] = process.argv.slice(2);
if (!home || home.startsWith('-') || (flag !== undefined && flag !== '--plan') || extra.length) {
  process.stderr.write('Usage: node scripts/genesis-launch.ts <home> [--plan]\n');
  process.exitCode = home === '--help' ? 0 : 2;
} else {
  try {
    const genesis = parseGenesis(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(join(home, 'genesis.json'))));
    if (genesis.networkProfile !== 'mainnet' || genesis.addressHrp !== 'qc') throw new TypeError('expected mainnet/qc');
    const backend = createOpensslBackend();
    await new QubitcentApp({ genesis, registry: registryForProfile('mainnet'), backend, strict: true }).initChain();
    const report = await reviewLaunch(home, genesis, backend, flag === '--plan' ? 'plan' : 'verify');
    process.stdout.write(JSON.stringify({
      ...report, note: 'Local bootstrap policy only. Operator independence and evidence require external review.',
    }, null, 2) + '\n');
    if (report.mode === 'verify' && !report.accepted) process.exitCode = 3;
  } catch (error) {
    process.stderr.write('launch review failed: ' + (error as Error).message + '\n');
    process.exitCode = 1;
  }
}
