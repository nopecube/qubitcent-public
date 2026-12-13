// Child process of the hard-kill test: opens a privval, signs one vote, reports the signature, then
// idles until the parent kills it. It never calls close(), so the lock file and state stay behind.
import { fromHex, hex } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { FilePrivVal } from '../src/index.ts';

const [dir, chainHex, consKeyHex, heightArg, roundArg, tsArg] = process.argv.slice(2);
if (dir === undefined || chainHex === undefined || consKeyHex === undefined || heightArg === undefined || roundArg === undefined || tsArg === undefined) {
  throw new Error('usage: privval-child <dir> <chainHex> <consKeyHex> <height> <round> <timestampMs>');
}
const pv = await FilePrivVal.open(dir, createOpensslBackend());
const sig = await pv.signVote(
  fromHex(chainHex),
  { type: 1, height: BigInt(heightArg), round: Number(roundArg), blockId: new Uint8Array(32).fill(9), timestampMs: BigInt(tsArg), validatorAddress: new Uint8Array(20), validatorIndex: 0 },
  fromHex(consKeyHex),
);
process.stdout.write(`SIGNED ${hex(sig)}\n`);
setInterval(() => {}, 1000);
