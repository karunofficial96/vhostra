import { realpath, stat } from 'node:fs/promises'
import path, { isAbsolute, join } from 'node:path'
import type { Site } from './store.js'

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

function containsPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Resolve only registered, non-built-in Sites. Real paths prevent symlinked
 * working directories from escaping a Site's mount. Nested roots use the most
 * specific registered root; ties are reported as ambiguous. */
export async function resolveCommandSite(sites: Site[], currentDirectory: string, requested?: string): Promise<Site> {
  const cwd = await realpath(currentDirectory).catch(() => { throw new Error('The terminal working directory is unavailable.') })
  const roots = await Promise.all(sites.filter(site => !site.builtIn).map(async site => ({
    site,
    root: await realpath(site.documentRoot).catch(() => null),
  })))
  const matching = roots.filter((entry): entry is { site: Site; root: string } => Boolean(entry.root) && containsPath(entry.root!, cwd))
  if (requested) {
    const matches = sites.filter(site => !site.builtIn && [site.id, site.name, (() => { try { return new URL(site.url).hostname } catch { return '' } })()].some(value => value.toLowerCase() === requested.toLowerCase()))
    if (matches.length !== 1) throw new Error(matches.length ? `Site selector “${requested}” is ambiguous. Use its Site ID.` : `No registered Site matches “${requested}”. Use vhostra sites list to inspect registered Sites.`)
    const selected = matches[0]
    const selectedRoot = await realpath(selected.documentRoot).catch(() => null)
    if (!selectedRoot) throw new Error(`The selected Site “${selected.name}” has an unavailable project directory.`)
    if (matching.some(entry => entry.site.id !== selected.id && entry.root.length >= selectedRoot.length)) throw new Error(`The terminal is inside another registered Site. Change to “${selected.name}” or its subdirectory before running a command.`)
    return selected
  }
  if (!matching.length) throw new Error('No registered Vhostra Site contains the terminal working directory. Change to a Site project directory or pass --site <hostname|name|id>.')
  const depth = Math.max(...matching.map(entry => entry.root.length))
  const deepest = matching.filter(entry => entry.root.length === depth)
  if (deepest.length !== 1) throw new Error('The terminal directory matches more than one registered Site. Use --site <hostname|name|id> to select one.')
  return deepest[0].site
}

/** Turn validated terminal argv into one command for the existing Site runner.
 * Every argument is single-quoted for Bash so spaces and shell metacharacters
 * remain data; only the allow-listed executable is inserted unquoted. */
export function buildSiteToolCommand(tool: 'php' | 'composer' | 'wp', args: string[], siteRoot: string, currentDirectory: string, projectRoot = false): string {
  if (!args.length) throw new Error(`Provide arguments for ${tool}; see vhostra ${tool} --help.`)
  if (args.some(value => /[\0\r\n]/.test(value))) throw new Error('Site CLI arguments must be single-line values.')
  const root = path.resolve(siteRoot)
  const cwd = path.resolve(currentDirectory)
  const work = projectRoot ? root : cwd
  if (!containsPath(root, work)) throw new Error('The selected command directory is outside the registered Site root.')
  const relative = path.relative(root, work).split(path.sep).join('/')
  const directory = path.posix.join('/workspace', relative)
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
  const invocation = [tool, ...args].map(quote).join(' ')
  const command = `cd -- ${quote(directory)} && exec ${invocation}`
  if (command.length > 4096) throw new Error('The complete Site CLI command must not exceed 4,096 characters.')
  return command
}
