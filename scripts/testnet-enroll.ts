/** One offline, disposable testnet enrollment. The coordinator receives public material only. */
import { mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { encodePolicy, equal, hex, QC_SUITE_1, suiteKeygen, validatorAddress } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { FilePrivVal, nodePaths, writeNewFile } from '@qubitcent/node';

const usage = [
  'Usage: node scripts/testnet-enroll.ts <new-operator-home>',
  'Choose a new directory in an existing private parent outside the checkout.',
  'On Windows, set an operator-only ACL on the parent first. Local test keys are unencrypted.',
  'This creates no genesis or voting rights. Share only registration.json.',
].join('\n');

async function makePrivateDirectory(directory: string) {
  await mkdir(directory, { mode: 0o700 });
  // Fail before generating keys on a volume that ignores owner-only mode.
  if (process.platform !== 'win32' && ((await stat(directory)).mode & 0o077) !== 0) {
    throw new Error('Private directory permissions unavailable');
  }
}

async function enroll(home: string) {
  // Claim the home exclusively. A failed attempt is never resumed or overwritten.
  await makePrivateDirectory(home);
  await writeNewFile(join(home, '.gitignore'), '*\n', 0o600);
  const operator = join(home, 'operator');
  const consensus = nodePaths(home).privval;
  await makePrivateDirectory(operator);
  await makePrivateDirectory(consensus);

  const backend = createOpensslBackend();
  async function provision(path: string, asPolicy: boolean) {
    const keys = await suiteKeygen(backend, QC_SUITE_1);
    try {
      const publicKey = await FilePrivVal.addKeyFile(path, keys);
      return asPolicy
        ? encodePolicy({ suiteId: keys.suiteId, pkA: keys.a.publicKey, pkB: keys.b.publicKey })
        : publicKey;
    } finally {
      keys.a.secretKey.fill(0);
      keys.b.secretKey.fill(0);
    }
  }
  const policy = await provision(operator, true);
  const consKey = await provision(consensus, false);
  if (equal(policy.subarray(2), consKey)) throw new Error('Distinct key sets required');

  // Write this file last. Never serialize an internal key record into the registration.
  const registration = {
    networkProfile: 'testnet', addressHrp: 'tqc',
    operatorPolicy: hex(policy), consKey: hex(consKey), consensusAddress: hex(validatorAddress(consKey)),
  };
  await writeNewFile(join(home, 'registration.json'), JSON.stringify(registration, null, 2) + '\n', 0o600);
}

const [directory, ...extra] = process.argv.slice(2);
if (!directory?.trim() || directory.startsWith('-') || extra.length) {
  process.stderr.write(usage + '\n');
  process.exitCode = directory === '--help' && !extra.length ? 0 : 2;
} else {
  try {
    await enroll(resolve(directory));
    process.stdout.write('Local testnet keys created. Keep the unencrypted operator and privval directories private. Share only registration.json. No node started.\n');
  } catch {
    // Omit paths, backend messages and key material. A partial directory stays private.
    process.stderr.write('Enrollment stopped. Use a new directory under an existing private parent. Never share an incomplete home.\n');
    process.exitCode = 1;
  }
}
