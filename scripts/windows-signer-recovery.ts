import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtempDisposable } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { consVerify, CTX, equal, QC_SUITE_1, suiteKeygen, voteSignBytes } from '@qubitcent/core';
import type { Vote } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { FilePrivVal } from '@qubitcent/node';

// A rehearsal with a newly generated key. No argument or environment setting supplies a signer directory.
assert.equal(process.platform, 'win32', 'This rehearsal requires Windows and NTFS.');
assert.ok(process.env.SystemRoot);
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const backend = createOpensslBackend();
const chainId = randomBytes(48);
const vote: Omit<Vote, 'signature'> = {
  type: 2, height: 17n, round: 1, blockId: randomBytes(32), timestampMs: 1000n,
  validatorAddress: new Uint8Array(20), validatorIndex: 0,
};

async function rehearse(): Promise<void> {
  await using tmp = await mkdtempDisposable(join(tmpdir(), 'qubitcent-recovery-'));
  function runPowerShell(command: string): string {
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; " + command], {
      cwd: tmp.path, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    }).trim();
  }
  const fs = runPowerShell('[IO.DriveInfo]::new([IO.Path]::GetPathRoot((Get-Location).Path)).DriveFormat');
  assert.equal(fs, 'NTFS', 'The working volume must be NTFS.');
  const source = join(tmp.path, 'source');
  const dest = join(tmp.path, 'dest');
  const bare = join(tmp.path, 'key-only');
  await mkdir(bare);
  const consKey = await FilePrivVal.addKeyFile(source, await suiteKeygen(backend, QC_SUITE_1));
  const challenge = await FilePrivVal.prepareTakeover(dest, chainId);
  // Exercise Windows CurrentUser DPAPI in the actual account. Only public pass/fail facts leave the rehearsal.
  runPowerShell(`
    Add-Type -AssemblyName System.Security
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $plain = [IO.File]::ReadAllBytes((Join-Path $PWD 'source/priv_validator_key.json'))
    $cipher = [Security.Cryptography.ProtectedData]::Protect($plain, $null, $scope)
    [Array]::Clear($plain, 0, $plain.Length)
    $backup = Join-Path $PWD 'backup.dpapi'
    [IO.File]::WriteAllBytes($backup, $cipher)
    $damaged = [IO.File]::ReadAllBytes($backup)
    $damaged[-1] = $damaged[-1] -bxor 1
    $rejected = $false
    try { [void][Security.Cryptography.ProtectedData]::Unprotect($damaged, $null, $scope) }
    catch { $rejected = $true }
    if (!$rejected) { throw 'Damaged backup was accepted.' }
    $restored = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($backup), $null, $scope)
    try {
      [IO.File]::WriteAllBytes((Join-Path $PWD 'dest/priv_validator_key.json'), $restored)
      [IO.File]::WriteAllBytes((Join-Path $PWD 'key-only/priv_validator_key.json'), $restored)
    } finally { [Array]::Clear($restored, 0, $restored.Length) }
  `);
  await assert.rejects(FilePrivVal.open(bare, backend, { chainId }), { code: 'STATE_CORRUPT' });
  await assert.rejects(FilePrivVal.open(dest, backend, { chainId }), { code: 'HANDED_OVER' });

  const transfer = join(tmp.path, 'handover.json');
  const old = await FilePrivVal.open(source, backend, { chainId });
  let original: Uint8Array;
  try {
    original = await old.signVote(chainId, vote, consKey);
    await old.handover(transfer, challenge);
    await assert.rejects(old.signVote(chainId, vote, consKey), { code: 'CLOSED' });
  } finally { await old.close(); }
  await assert.rejects(FilePrivVal.open(source, backend, { chainId }), { code: 'HANDED_OVER' });

  const next = await FilePrivVal.open(dest, backend, { chainId, takeover: transfer });
  try {
    assert.equal(next.lastSignedHeight(), vote.height);
    assert.ok(equal(original, await next.signVote(chainId, vote, consKey)));
    await assert.rejects(next.signVote(chainId, { ...vote, blockId: null }, consKey), { code: 'CONFLICT' });
    await assert.rejects(next.signVote(chainId, { ...vote, height: 16n }, consKey), { code: 'REGRESSION' });
    const successor = { ...vote, height: 18n, round: 0 };
    const signature = await next.signVote(chainId, successor, consKey);
    assert.ok(await consVerify(backend, consKey, voteSignBytes(chainId, successor), CTX.cons, signature));
  } finally { await next.close(); }
  const reopened = await FilePrivVal.open(dest, backend, { chainId });
  try {
    assert.equal(reopened.lastSignedHeight(), 18n);
    await assert.rejects(reopened.signVote(chainId, vote, consKey), { code: 'REGRESSION' });
  } finally { await reopened.close(); }
  await assert.rejects(FilePrivVal.open(dest, backend, { chainId, takeover: transfer }), { code: 'BAD_HANDOVER' });
}

await rehearse();
console.log(JSON.stringify({
  status: 'passed', machine: hostname(), volume: 'NTFS', node: process.versions.node, openssl: process.versions.openssl,
  backup: 'DPAPI CurrentUser', damagedBackupRejected: true, keyOnlyStartupRejected: true, sourceRetired: true,
  sameVoteReplayed: true, conflictingVoteRejected: true, lowerVoteRejected: true,
  successorSignatureVerified: true, reopenedHeight: '18', reusedTransferRejected: true,
  temporaryDirectoriesRemoved: true, physicalPowerLossTested: false,
}));
