import { DEFAULT_UI_STATE } from '@garden/shared'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { GardenEvent } from '../domain/types.js'
import type { GitPort, OverlayState, StorePort } from './ports.js'
import { createProjection, type Projection } from './projection.js'
import { watchRepoRoots } from './repoRoots.js'

const emptyOverlay: OverlayState = {
  version: 2,
  tmuxNames: {},
  ui: DEFAULT_UI_STATE,
  watches: [],
  alerts: [],
  digests: [],
  pipes: {},
  reviews: { links: {} },
}

/**
 * A real projection, so these tests exercise the same fold production runs. Nothing here
 * seeds a session state: every session starts from a dispatched event, which is the only way
 * to catch a field the fold never fills in.
 */
function harness(repoRoot: (cwd: string) => Promise<string>) {
  const store: StorePort = {
    read: () => emptyOverlay,
    write: () => undefined,
  }
  const asked: string[] = []
  const git: Pick<GitPort, 'repoRoot'> = {
    repoRoot: (cwd) => {
      asked.push(cwd)
      return repoRoot(cwd)
    },
  }
  const projection = createProjection(store)
  return { projection, git, asked, stop: watchRepoRoots({ git, projection }) }
}

const transcript = (
  cwd: string,
  sessionId = 'sid-1',
  lastActivity = 1_700_000_000_000,
): GardenEvent => ({
  type: 'transcript-changed',
  path: `/t-${sessionId}.jsonl`,
  record: {
    sessionId,
    cwd,
    title: 'A session',
    lastPrompt: null,
    recap: null,
    lastActivity,
  },
})

const sessionOf = (projection: Projection, id: string) =>
  projection.sessions().find((session) => session.id === id)

describe('watchRepoRoots', () => {
  it('gives a session discovered from a transcript the root git resolved for its cwd', async () => {
    const worktree = '/Users/dev/repo/.worktrees/feat/x'
    const { projection, asked, stop } = harness(() => Promise.resolve('/Users/dev/repo'))
    try {
      projection.dispatch(transcript(worktree))
      await vi.waitFor(() => {
        expect(sessionOf(projection, 'sid-1')?.repoRoot).toBe('/Users/dev/repo')
      })
      expect(asked).toEqual([worktree])
    } finally {
      stop()
    }
  })

  it('resolves a session registered by a use case as well as one read from a transcript', async () => {
    const { projection, stop } = harness(() => Promise.resolve('/Users/dev/repo'))
    try {
      projection.dispatch({
        type: 'session-registered',
        id: 'sid-2',
        tmuxName: 'repo',
        cwd: '/Users/dev/repo',
      })
      await vi.waitFor(() => {
        expect(sessionOf(projection, 'sid-2')?.repoRoot).toBe('/Users/dev/repo')
      })
    } finally {
      stop()
    }
  })

  it('leaves a session outside any repo with no root, and otherwise intact', async () => {
    const { projection, asked, stop } = harness(() => Promise.reject(new Error('not a repository')))
    try {
      projection.dispatch(transcript(tmpdir()))
      await vi.waitFor(() => {
        expect(asked).toEqual([tmpdir()])
      })
      expect(sessionOf(projection, 'sid-1')).toMatchObject({
        cwd: tmpdir(),
        repoRoot: null,
        title: 'A session',
      })
    } finally {
      stop()
    }
  })

  it('resolves a directory that is gone from its nearest existing parent', async () => {
    const repo = tmpdir()
    const { projection, stop } = harness((cwd) =>
      cwd === repo ? Promise.resolve(repo) : Promise.reject(new Error('no such directory')),
    )
    try {
      projection.dispatch(transcript(join(repo, 'garden-never-created', 'worktree')))
      await vi.waitFor(() => {
        expect(sessionOf(projection, 'sid-1')?.repoRoot).toBe(repo)
      })
    } finally {
      stop()
    }
  })

  it('asks git once per directory however many sessions appear in it', async () => {
    const { projection, asked, stop } = harness(() => Promise.resolve('/Users/dev/repo'))
    try {
      projection.dispatch(transcript('/Users/dev/repo', 'sid-1'))
      projection.dispatch(transcript('/Users/dev/repo', 'sid-2'))
      await vi.waitFor(() => {
        expect(sessionOf(projection, 'sid-2')?.repoRoot).toBe('/Users/dev/repo')
      })
      expect(asked).toEqual(['/Users/dev/repo'])
      expect(sessionOf(projection, 'sid-1')?.repoRoot).toBe('/Users/dev/repo')
    } finally {
      stop()
    }
  })

  it('keeps a cached cwd while any session still uses it and re-resolves it after the last leaves', async () => {
    const cwd = '/Users/dev/repo'
    let root = '/Users/dev/old-root'
    const { projection, asked, stop } = harness(() => Promise.resolve(root))
    try {
      projection.dispatch(transcript(cwd))
      projection.dispatch(transcript(cwd, 'sid-2', 1_700_086_400_000))
      await vi.waitFor(() => expect(sessionOf(projection, 'sid-2')?.repoRoot).toBe(root))
      projection.prepareSessionSweep(1_700_000_000_000 + 30 * 86_400_000 + 1)()
      expect(sessionOf(projection, 'sid-1')).toBeUndefined()
      expect(sessionOf(projection, 'sid-2')?.repoRoot).toBe(root)
      expect(asked).toEqual([cwd])

      projection.prepareSessionSweep(1_700_000_000_000 + 31 * 86_400_000 + 1)()
      root = '/Users/dev/new-root'
      projection.dispatch(transcript(cwd, 'sid-returned'))
      expect(sessionOf(projection, 'sid-returned')?.repoRoot).toBeNull()
      await vi.waitFor(() => expect(sessionOf(projection, 'sid-returned')?.repoRoot).toBe(root))
      expect(asked).toEqual([cwd, cwd])
    } finally {
      stop()
    }
  })

  it('stops asking once unsubscribed', async () => {
    const { projection, asked, stop } = harness(() => Promise.resolve('/Users/dev/repo'))
    stop()
    projection.dispatch(transcript('/Users/dev/repo'))
    await Promise.resolve()
    expect(asked).toEqual([])
  })
})
