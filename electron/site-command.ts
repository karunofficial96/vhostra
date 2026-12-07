import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export interface SiteCommandOwner { uid: number; gid: number }

/** Validate an explicitly submitted command while preserving normal shell
 * quoting. It is never interpolated into the Docker command line; the isolated
 * non-root container receives it as stdin to its own shell. */
export function validateSiteCommand(command: unknown): string {
  if (typeof command !== 'string' || command.trim().length === 0 || command.length > 4096 || /[\0\r\n]/.test(command)) {
    throw new Error('Enter one command of at most 4,096 characters.')
  }
  return command.trim()
}

export async function siteCommandOwner(documentRoot: string): Promise<SiteCommandOwner> {
  if (!isAbsolute(documentRoot) || documentRoot.includes(',') || /[\0\r\n]/.test(documentRoot)) {
    throw new Error('This Site path cannot be safely mounted into its isolated command container.')
  }
  const details = await stat(documentRoot)
  if (!details.isDirectory()) throw new Error('The Site document root is not a directory.')
  // Docker Desktop exposes Windows bind mounts through its Linux VM. A fixed,
  // unprivileged identity is used because NTFS ownership has no Linux UID/GID.
  // The Site's ACL remains authoritative for whether writes succeed.
  if (process.platform === 'win32') return { uid: 1000, gid: 1000 }
  const uid = typeof process.getuid === 'function' ? details.uid : Number.NaN
  const gid = typeof process.getgid === 'function' ? details.gid : Number.NaN
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid < 0) {
    throw new Error('A verified non-root Site file owner is unavailable on this platform; the command was not run.')
  }
  return { uid, gid }
}

export async function isWordPressRoot(documentRoot: string): Promise<boolean> {
  try {
    const [root, core] = await Promise.all([stat(join(documentRoot, 'wp-load.php')), stat(join(documentRoot, 'wp-includes/version.php'))])
    return root.isFile() && core.isFile()
  } catch { return false }
}
