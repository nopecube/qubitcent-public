// Check the Git index so the same command covers staged changes and a clean CI checkout.
import { execFileSync, spawnSync } from 'node:child_process';

const paths = (output: string): string[] => output.split('\0').filter(Boolean);
const tracked = paths(execFileSync('git', ['ls-files', '--cached', '-z'], { encoding: 'utf8' }));
const signerFile = /(?:^|\/)(?:priv_validator_key(?:\.\d+)?\.json|privval_state\.json|\.fixtures[^/]*\.json)$/;
const candidates = new Set(tracked.filter((path) => signerFile.test(path)));

// File names can change. Detect the secret fields used by the signer, wallet backups and fixtures.
// git grep prints names only. A match never writes key material to CI logs.
const fields = '"(skA|skB|secretKeyHex|aSec|bSec)"[[:space:]]*:[[:space:]]*"[[:xdigit:]]{64,}"';
const pem = '-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----[[:space:]]*$';
const match = spawnSync('git', ['grep', '--cached', '-I', '-l', '-z', '-E', '-e', fields, '-e', pem, '--'],
  { encoding: 'utf8' });
if (match.error) throw match.error;
if (match.status !== 0 && match.status !== 1) throw new Error('git grep could not inspect the index');

for (const path of paths(match.stdout)) candidates.add(path);
if (candidates.size > 0) {
  for (const path of [...candidates].sort()) console.error('Review staged key material or signer state in', JSON.stringify(path));
  process.exitCode = 1;
} else {
  console.log('No Qubitcent key-file or PEM markers found in the Git index.');
}
