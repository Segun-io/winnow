// Files by the place they really are in. Anything in a path can be replaced by a link at any time, so this is looked at
// when a file is opened, and what is read after that is the open file and not its path.
import { constants } from 'node:fs'
import { type FileHandle, lstat, open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

/** Not through a link, and without waiting for the other end of a pipe. Windows has neither flag. */
const READ = constants.O_RDONLY | ((constants.O_NOFOLLOW as number | undefined) ?? 0) | ((constants.O_NONBLOCK as number | undefined) ?? 0)

/** Both without links. */
export function isWithin(path: string, folder: string): boolean {
  const steps = relative(folder, path)
  return steps !== '..' && !steps.startsWith(`..${sep}`) && !isAbsolute(steps)
}

/** One spelling per path, whatever links or letter case it was reached by. What is missing keeps its name. */
export async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(await canonical(parent), basename(path))
  }
}

/**
 * Whether a path is that of a folder or of something in it, whatever way it leads there. Some systems have several paths
 * to one folder without any link, such as a drive that is mounted twice. So this compares the folders themselves too.
 */
export async function leadsInto(path: string, folder: string): Promise<boolean> {
  const [start, end] = await Promise.all([canonical(path), canonical(folder)])
  if (isWithin(start, end)) return true
  const wanted = await identityOf(end)
  if (wanted === null) return false
  for (let step = start; ; step = dirname(step)) {
    if ((await identityOf(step)) === wanted) return true
    if (dirname(step) === step) return false
  }
}

async function identityOf(path: string): Promise<string | null> {
  const info = await stat(path, { bigint: true }).catch(() => null)
  return info && `${info.dev}/${info.ino}`
}

/** Rejects if the path has a link in it, or if there is nothing. */
export async function checkNoLinks(path: string): Promise<void> {
  if ((await realpath(path)) !== path) throw new Error(`${path} is a link to elsewhere, or in one`)
}

/** Opens a file to read it. Null if it can't be, if it isn't a regular file, or if its path has a link in it. */
export async function openWithoutLinks(path: string): Promise<FileHandle | null> {
  const handle = await open(path, READ).catch(() => null)
  if (!handle) return null
  try {
    const opened = await handle.stat({ bigint: true })
    // After opening it, because a folder can have become a link just before.
    await checkNoLinks(path)
    const there = await lstat(path, { bigint: true })
    if (opened.isFile() && opened.dev === there.dev && opened.ino === there.ino) return handle
  } catch {
    // It is gone, or somewhere else.
  }
  await handle.close()
  return null
}

/** The same for a file that a folder is said to have. The folder itself can be a link. Null if the file is elsewhere. */
export async function openInside(folder: string, path: string): Promise<FileHandle | null> {
  const paths = await Promise.all([realpath(path), realpath(folder)]).catch(() => null)
  return paths && isWithin(...paths) ? openWithoutLinks(paths[0]) : null
}
