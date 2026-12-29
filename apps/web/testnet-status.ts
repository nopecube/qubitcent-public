import { readFileSync } from 'node:fs';

export const repo = 'https://github.com/nopecube/qubitcent-public';

// This is a dated publication record. It has no authority to configure a wallet or open a node.
export function preparation(source: string) {
  const record = JSON.parse(source);
  const { reviewed, independentOperators, verifiedHttpsSources, approvedValidatorKeys } = record;
  const counts = [independentOperators, verifiedHttpsSources, approvedValidatorKeys, record.pendingValidatorApplications];
  if (typeof reviewed !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(reviewed) || new Date(reviewed).toISOString().slice(0, 10) !== reviewed ||
    counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
    approvedValidatorKeys > 64 || verifiedHttpsSources > 2 ||
    record.applications !== 'open' || record.publicConnections !== 'closed' ||
    record.realValue !== false || record.confidentialReportingVerified !== true ||
    record.reportingDrillDate !== '2026-12-14' || reviewed < record.reportingDrillDate ||
    record.verifiedPublicDays !== 0 || record.openingDecision !== null || record.publicChainId !== null ||
    !Array.isArray(record.endpoints) || record.endpoints.length !== 0 ||
    record.evidence !== repo + '/blob/main/docs/testnet-status.md') {
    throw new Error('Review the public testnet status and localized instructions before publishing');
  }
  return record;
}

export function readPreparation() {
  return preparation(readFileSync(new URL('./public/testnet-status.json', import.meta.url), 'utf8'));
}
