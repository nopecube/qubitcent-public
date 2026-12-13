import { genesisValidatorQuorum } from '@qubitcent/core/quorum';

export const sizes = [4, 6, 7, 16, 32, 64];
export function scenario(hash: string) {
  const match = /^#quorum\/(4|6|7|16|32|64)\/(0|[1-9]\d?)$/.exec(hash);
  if (match && Number(match[2]) <= Number(match[1])) return { total: Number(match[1]), offline: Number(match[2]) };
  return undefined;
}
export function shareUrl(origin: string, total: number, offline: number) {
  const hash = '#quorum/' + total + '/' + offline;
  if (!scenario(hash)) throw new RangeError('Invalid quorum example');
  return new URL('/' + hash, origin).href;
}

export function evaluate(total: number, offline: number) {
  if (!sizes.includes(total) || !Number.isInteger(offline) || offline < 0 || offline > total) throw new RangeError('Invalid quorum example');
  const quorum = genesisValidatorQuorum(Array.from({ length: total }, () => ({ power: 1n })));
  const needed = quorum.minimumCommitKeys;
  const available = total - offline;
  return { needed, available, enough: available >= needed };
}
