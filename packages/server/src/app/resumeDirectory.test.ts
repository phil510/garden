import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MissingDirectoryError } from './errors.js'
import { resumeDirectory } from './resumeDirectory.js'

describe('resumeDirectory', () => {
  let scratch: string
  let repo: string

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'garden-resume-directory-'))
    repo = join(scratch, 'repo')
    mkdirSync(repo)
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  /** git's answers by directory; it fails for any other, as it does outside a repo. */
  function fakeGit(roots: Record<string, string>, { bare = false } = {}) {
    const asked: string[] = []
    return {
      asked,
      repoRoot: (cwd: string) => {
        asked.push(cwd)
        const root = roots[cwd]
        return root === undefined
          ? Promise.reject(new Error('not a git repository'))
          : Promise.resolve(root)
      },
      isBareRepository: () => Promise.resolve(bare),
    }
  }

  it('keeps a recorded directory that exists, without asking git', async () => {
    const git = fakeGit({})
    expect(await resumeDirectory(git, { cwd: repo, repoRoot: '/elsewhere' })).toBe(repo)
    expect(git.asked).toEqual([])
  })

  it('finds the main checkout from the nearest existing parent when no root is known', async () => {
    const missing = join(repo, '.worktrees', 'fix', 'gone')
    expect(await resumeDirectory(fakeGit({ [repo]: repo }), { cwd: missing, repoRoot: null })).toBe(
      repo,
    )
  })

  it('prefers the known root over a different repo enclosing the missing directory', async () => {
    const git = fakeGit({ [scratch]: scratch, [repo]: repo })
    const missing = join(scratch, 'outside')
    expect(await resumeDirectory(git, { cwd: missing, repoRoot: repo })).toBe(repo)
  })

  it.each([
    ['nothing above it is in a repo', () => fakeGit({}), null],
    ['the repo is bare', () => fakeGit({ [repo]: repo }, { bare: true }), null],
    [
      'the common git directory sits in no working tree of its own',
      () => fakeGit({ [repo]: '/super/.git/modules', '/super/.git/modules': '/super' }),
      null,
    ],
    ['the known main checkout is gone too', () => fakeGit({}), '/gone/repo'],
  ])('names the missing directory when %s', async (_label, git, repoRoot) => {
    const missing = join(repo, 'gone')
    const resolving = resumeDirectory(git(), { cwd: missing, repoRoot })
    await expect(resolving).rejects.toBeInstanceOf(MissingDirectoryError)
    await expect(resolving).rejects.toThrow(missing)
  })

  it('refuses a session with no recorded directory', async () => {
    await expect(resumeDirectory(fakeGit({}), { cwd: '', repoRoot: null })).rejects.toBeInstanceOf(
      MissingDirectoryError,
    )
  })
})
