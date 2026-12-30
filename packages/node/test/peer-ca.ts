import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// The system CLI and Node's TLS library can be different implementations.
// Use named P-256 parameters for both the issuer and leaf requests.
export const peerKeyArgs = [
  '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
];

export async function createPeerCa(
  dir: string, run: (args: string[]) => Promise<unknown>, name: 'ca' | 'other-ca', purpose: 'doctor' | 'transport',
): Promise<Buffer> {
  const transport = purpose === 'transport';
  const file = name + '.cnf';
  // Set the issuer extensions explicitly, independently of the host's openssl.cnf.
  await writeFile(join(dir, file), [
    '[req]', 'distinguished_name=dn', '[dn]', '[issuer]',
    'basicConstraints=critical,CA:TRUE', 'subjectKeyIdentifier=hash',
    'keyUsage=critical,keyCertSign' + (transport ? ',cRLSign' : ''), '',
  ].join('\n'), { flag: 'wx' });
  await run([
    'req', '-x509', '-sha256', ...peerKeyArgs, '-keyout', name + '.key', '-out', name + '.pem',
    '-subj', '/CN=' + (transport ? 'Qubitcent Test CA' : name), '-days', transport ? '2' : '20',
    '-config', file, '-extensions', 'issuer',
  ]);
  const pem = await readFile(join(dir, name + '.pem'));
  assert.ok(new X509Certificate(pem).ca, 'the test issuer must be a CA before issuing peer certificates');
  return pem;
}
