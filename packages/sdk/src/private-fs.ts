import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DeliveryError } from './errors.js';

export type PrivateDirectoryErrorCode = 'unsafe_cache' | 'unsafe_destination';

/**
 * Create or verify a private (0700), owner-owned directory without following
 * symlinks at any path segment and without modifying pre-existing directories.
 */
export async function ensurePrivateDirectory(
  input: string,
  code: PrivateDirectoryErrorCode,
): Promise<string> {
  if (process.platform === 'win32') {
    throw new DeliveryError('unsupported_platform', 'Private filesystem helpers require POSIX');
  }
  const label = code === 'unsafe_cache' ? 'Cache' : 'Destination';
  const root = resolve(input);
  let cursor = '/';
  for (const part of root.split('/').filter(Boolean)) {
    cursor = join(cursor, part);
    let created = false;
    let info;
    try {
      info = await lstat(cursor);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      try {
        await mkdir(cursor, { mode: 0o700 });
        created = true;
      } catch (createError: unknown) {
        if ((createError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw createError;
        info = await lstat(cursor);
      }
    }
    if (created) {
      await chmod(cursor, 0o700);
      info = await lstat(cursor);
    }
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new DeliveryError(code, `${label} path contains a symlink or non-directory`);
    }
  }
  const real = await realpath(root);
  if (real !== root) {
    throw new DeliveryError(code, `${label} resolves through a symlink`);
  }
  const final = await lstat(root);
  if (
    final.isSymbolicLink() ||
    !final.isDirectory() ||
    (final.mode & 0o077) !== 0 ||
    (process.getuid && final.uid !== process.getuid())
  ) {
    throw new DeliveryError(
      code,
      'Existing directory must be private and owned by the current user',
    );
  }
  return root;
}
