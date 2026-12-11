import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DeliveryError } from './errors.js';

export type PrivateDirectoryErrorCode = 'unsafe_cache' | 'unsafe_destination';

/** Linux's limit on symlinks in one lookup. It also ends a loop of links. */
const MAX_SYSTEM_LINKS = 40;

/** Who counts as root. Tests replace these to exercise the rule without root-owned fixtures. */
export const privateFsInternals = {
  /** Owner of the symlinks the operating system ships, such as macOS's `/tmp` and `/var`. */
  systemUid: 0,
  runsAsRoot: (): boolean => process.geteuid?.() === 0,
};

/**
 * Whether only root could have put this symlink here: root owns the link, and root owns the
 * directory holding it and nobody else can write that directory. `/tmp` and `/var` on macOS and
 * `/home` on an image-based Linux are such links.
 *
 * Both halves matter. Another local user cannot create a root-owned link, and cannot place any
 * entry in a directory only root can write, which also rules out a hard link to an existing
 * root-owned symlink planted in a shared directory such as a sticky `/tmp`.
 *
 * A process running as root owns every link its own tools create, such as one checked out from a
 * repository, so ownership proves nothing there. It follows only a link held directly in `/`.
 */
async function isSystemLink(link: Stats, directory: string): Promise<boolean> {
  const { systemUid, runsAsRoot } = privateFsInternals;
  if (link.uid !== systemUid) return false;
  if (runsAsRoot() && directory !== '/') return false;
  const parent = await lstat(directory);
  return parent.isDirectory() && parent.uid === systemUid && (parent.mode & 0o022) === 0;
}

/**
 * Create or verify a private (0700), owner-owned directory and return its canonical path, which
 * holds no symlink. Pre-existing directories are never modified. With `create: false` nothing is
 * created and a missing directory rejects with the `ENOENT` error.
 *
 * The walk follows a symlink only when root alone could have created it (see `isSystemLink`),
 * then checks every segment of the link's target the same way. Any other symlink is refused, so
 * another local user cannot redirect the directory through a link they planted.
 */
export async function ensurePrivateDirectory(
  input: string,
  code: PrivateDirectoryErrorCode,
  { create = true }: { create?: boolean } = {},
): Promise<string> {
  if (process.platform === 'win32') {
    throw new DeliveryError('unsupported_platform', 'Private filesystem helpers require POSIX');
  }
  const label = code === 'unsafe_cache' ? 'Cache' : 'Destination';
  const pending = resolve(input).split('/').filter(Boolean);
  // Always a path this walk has verified: real directories from the root down.
  let cursor = '/';
  let links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    // Only a link's target can hold these. `cursor` has no symlink, so its parent is lexical.
    if (part === '.') continue;
    if (part === '..') {
      cursor = dirname(cursor);
      continue;
    }
    const next = join(cursor, part);
    let created = false;
    let info;
    try {
      info = await lstat(next);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' || !create) throw error;
      try {
        await mkdir(next, { mode: 0o700 });
        created = true;
      } catch (createError: unknown) {
        if ((createError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw createError;
        info = await lstat(next);
      }
    }
    if (created) {
      await chmod(next, 0o700);
      info = await lstat(next);
    }
    if (info?.isSymbolicLink()) {
      if (++links > MAX_SYSTEM_LINKS || !(await isSystemLink(info, cursor))) {
        throw new DeliveryError(
          code,
          `${label} path contains a symlink that is not a root-owned system link: ${next}`,
        );
      }
      const target = await readlink(next);
      if (isAbsolute(target)) cursor = '/';
      pending.unshift(...target.split('/').filter(Boolean));
      continue;
    }
    if (!info?.isDirectory()) {
      throw new DeliveryError(code, `${label} path contains a non-directory: ${next}`);
    }
    cursor = next;
  }
  const real = await realpath(cursor);
  if (real !== cursor) {
    throw new DeliveryError(code, `${label} resolves through a symlink`);
  }
  const final = await lstat(cursor);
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
  return cursor;
}
