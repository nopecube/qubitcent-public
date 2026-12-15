import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Creates `path`, which must not exist (`wx`), with `data`, fsynced before it is closed. `mode` applies to
 * the new file. A failed write removes the partial file and rethrows.
 */
export const writeNewFile = async (path: string, data: string | Uint8Array, mode?: number): Promise<void> => {
  const fh = await open(path, 'wx', mode);
  try {
    try {
      await (typeof data === 'string' ? fh.writeFile(data, 'utf8') : fh.writeFile(data));
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (e) {
    await unlink(path).catch(() => undefined);
    throw e;
  }
};

/**
 * Temp file in the same directory, fsync, rename over the target: a reader never sees a partial file. The
 * temp file is `<path>.<pid>.<random>.tmp`; it is removed and the error rethrown when the rename fails.
 * On POSIX, also sync the containing directory to persist the replacement. Node on Windows cannot
 * open directory handles with the flags needed for this sync.
 */
export const writeAtomic = async (path: string, data: string | Uint8Array, mode?: number): Promise<void> => {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeNewFile(tmp, data, mode);
  try {
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  if (process.platform !== 'win32') {
    const directory = await open(dirname(path), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
};

/** Update a provisioned signer record. On Windows the file identity stays stable across updates. */
export async function writeSignerState(path: string, data: string, mode: number): Promise<void> {
  if (process.platform !== 'win32') return writeAtomic(path, data, mode);
  const fh = await open(path, 'r+');
  try {
    await fh.writeFile(data, 'utf8');
    await fh.truncate(Buffer.byteLength(data, 'utf8'));
    await fh.sync();
  } finally {
    await fh.close();
  }
}
