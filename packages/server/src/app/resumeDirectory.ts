import type { SessionState } from '@garden/shared'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { MissingDirectoryError } from './errors.js'
import type { GitPort } from './ports.js'

type ResumeGit = Pick<GitPort, 'repoRoot' | 'isBareRepository'>

/** An error other than absence (a permission, say) is not proof the directory is gone. */
async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

/** The path itself when it exists, or the closest directory above it that does. */
export async function nearestExistingDirectory(path: string): Promise<string> {
  let nearest = path
  while (nearest !== dirname(nearest) && !(await directoryExists(nearest)))
    nearest = dirname(nearest)
  return nearest
}

/** False for a bare clone's directory and for a submodule's `.git/modules`, which git also gives
 *  as repo roots but which hold no working tree. */
async function isMainCheckout(git: ResumeGit, root: string): Promise<boolean> {
  return (await git.repoRoot(root)) === root && !(await git.isBareRepository(root))
}

/**
 * The directory to resume a session in: its recorded one, or its repo's main checkout when that
 * is gone, as a removed worktree is. A repo root resolved while the directory existed is
 * preferred, since a removed worktree outside its repo leaves no other trace of it; otherwise
 * git is asked from the nearest parent that still exists.
 */
export async function resumeDirectory(
  git: ResumeGit,
  { cwd, repoRoot }: Pick<SessionState, 'cwd' | 'repoRoot'>,
): Promise<string> {
  if (cwd === '')
    throw new MissingDirectoryError('cannot resume: the session has no recorded directory')
  if (await directoryExists(cwd)) return cwd
  try {
    const root = repoRoot ?? (await git.repoRoot(await nearestExistingDirectory(cwd)))
    if (await isMainCheckout(git, root)) return root
  } catch {
    // git found no repository, which the error below reports.
  }
  throw new MissingDirectoryError(
    `cannot resume: ${cwd} no longer exists, and no main checkout of its repo was found`,
  )
}
