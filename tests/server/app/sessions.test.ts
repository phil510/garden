import { fakeClaudeHarness } from '../../support/claudeHarness.js'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_UI_STATE } from '@garden/shared'
import { aSession } from '@garden/shared/fixtures'
import type { SessionState, UiState } from '@garden/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { GardenEvent } from '../../../packages/server/src/domain/types.js'
import type {
  OverlayState,
  StorePort,
  TmuxNewSessionRequest,
  TmuxPort,
} from '../../../packages/server/src/app/ports.js'
import { SessionMessagingError } from '../../../packages/server/src/app/errors.js'
import { createProjection, type Projection } from '../../../packages/server/src/app/projection.js'
import { raiseSessionAlert } from '../../../packages/server/src/app/alerts.js'
import {
  createSession,
  killSession,
  resumeSession,
  sendSessionMessage,
} from '../../../packages/server/src/app/sessions.js'

const scratch = mkdtempSync(join(tmpdir(), 'garden-sessions-'))
/** Where resumed sessions live: resume looks for the directory on disk. */
const repoDir = join(scratch, 'garden')
mkdirSync(repoDir)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const unusedGit = {
  repoRoot: () => Promise.reject(new Error('not used by this test')),
  isBareRepository: () => Promise.reject(new Error('not used by this test')),
}

const baseUiState: UiState = DEFAULT_UI_STATE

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

function fakeTmux(overrides: Partial<TmuxPort> = {}): TmuxPort {
  return {
    listPanes: () => Promise.resolve([]),
    newSession: () => Promise.reject(new Error('not used by this test')),
    respawnPane: () => Promise.reject(new Error('not used by this test')),
    killSession: () => Promise.reject(new Error('not used by this test')),
    ...overrides,
  }
}

/** `placementOf` defaults to "no placement" rather than throwing, since every
 *  `resumeSession` call reads it to decide whether a swarm needs unarchiving — a test with
 *  no swarms in play should not have to override it just to reach the tmux/dispatch
 *  behavior it actually exercises. `current()` exposes the overlay as mutated by the default
 *  `updateOverlay`, for tests (e.g. spawn recording) that don't override it. */
function fakeProjection(sessions: SessionState[] = [], overrides: Partial<Projection> = {}) {
  const dispatched: GardenEvent[] = []
  let current = emptyOverlay
  const projection: Projection = {
    sessions: () => sessions,
    uiState: () => {
      throw new Error('not used by this test')
    },
    dispatch: (event) => dispatched.push(event),
    updateUiState: () => {
      throw new Error('not used by this test')
    },
    subscribe: () => () => undefined,
    subscribeUiState: () => () => undefined,
    overlay: () => current,
    updateOverlay: (mutate) => {
      current = mutate(current)
      return current
    },
    subscribeOverlay: () => () => undefined,
    placementOf: () => undefined,
    ...overrides,
  }
  return { projection, dispatched, current: () => current }
}

/** In-memory StorePort: the projection's contract with the store is read-modify-write,
 *  so the fake has to hold what it was handed. */
function fakeStore(initial: OverlayState = emptyOverlay) {
  let current = initial
  const store: StorePort = {
    read: () => current,
    write: (state) => {
      current = state
    },
  }
  return { store, written: () => current }
}

describe('createSession', () => {
  it('starts tmux before registering the session, and returns its id and name', async () => {
    const calls: TmuxNewSessionRequest[] = []
    const tmux = fakeTmux({
      newSession: (request) => {
        calls.push(request)
        return Promise.resolve()
      },
    })
    const { projection, dispatched } = fakeProjection()

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(calls).toEqual([
      {
        name: 'garden',
        cwd: '/Users/dev/garden',
        port: 4310,
        sessionId: result.id,
        command: [
          'claude',
          '--session-id',
          result.id,
          '--settings',
          '/home/.garden/claude-settings.json',
        ],
      },
    ])
    expect(result.tmuxName).toBe('garden')
    expect(result.id).not.toBe('')
    expect(dispatched).toEqual([
      { type: 'session-registered', id: result.id, tmuxName: 'garden', cwd: '/Users/dev/garden' },
    ])
  })

  it('puts every token of a multi-token claudeCommand ahead of the session flags', async () => {
    const calls: TmuxNewSessionRequest[] = []
    const tmux = fakeTmux({
      newSession: (request) => {
        calls.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection()

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => [
          'tsx',
          'scripts/fake-claude.ts',
        ]),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(calls[0]?.command).toEqual([
      'tsx',
      'scripts/fake-claude.ts',
      '--session-id',
      result.id,
      '--settings',
      '/home/.garden/claude-settings.json',
    ])
  })

  it('calls readClaudeCommand fresh on every invocation rather than caching its first result', async () => {
    const calls: TmuxNewSessionRequest[] = []
    const tmux = fakeTmux({
      newSession: (request) => {
        calls.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection()
    const results: readonly (readonly string[])[] = [
      ['claude'],
      ['ec', 'bedrock', 'launch', 'claude', '--'],
    ]
    let readCount = 0
    const readClaudeCommand = () => results[readCount++] ?? ['claude']
    const deps = {
      tmux,
      projection,
      serverPort: 4310,
      harness: fakeClaudeHarness('/home/.garden/claude-settings.json', readClaudeCommand),
    }

    await createSession(deps, { cwd: '/Users/dev/garden' })
    await createSession(deps, { cwd: '/Users/dev/garden' })

    expect(readCount).toBe(2)
    expect(calls[0]?.command.slice(0, 1)).toEqual(['claude'])
    expect(calls[1]?.command.slice(0, 5)).toEqual(['ec', 'bedrock', 'launch', 'claude', '--'])
  })

  it('adds --permission-mode bypassPermissions ahead of --settings when configured', async () => {
    const calls: TmuxNewSessionRequest[] = []
    const tmux = fakeTmux({
      newSession: (request) => {
        calls.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection()

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        permissionMode: 'bypassPermissions',
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(calls[0]?.command).toEqual([
      'claude',
      '--session-id',
      result.id,
      '--permission-mode',
      'bypassPermissions',
      '--settings',
      '/home/.garden/claude-settings.json',
    ])
  })

  it('adds --model and --effort ahead of --settings, each independently', async () => {
    const calls: TmuxNewSessionRequest[] = []
    const tmux = fakeTmux({
      newSession: (request) => {
        calls.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection()
    const deps = {
      tmux,
      projection,
      serverPort: 4310,
      harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
    }

    const both = await createSession(deps, {
      cwd: '/Users/dev/garden',
      model: 'opus',
      effort: 'high',
    })
    await createSession(deps, { cwd: '/Users/dev/garden', model: 'sonnet' })
    await createSession(deps, { cwd: '/Users/dev/garden', effort: 'max' })

    expect(calls[0]?.command).toEqual([
      'claude',
      '--session-id',
      both.id,
      '--model',
      'opus',
      '--effort',
      'high',
      '--settings',
      '/home/.garden/claude-settings.json',
    ])
    expect(calls[1]?.command.slice(3, 5)).toEqual(['--model', 'sonnet'])
    expect(calls[1]?.command).not.toContain('--effort')
    expect(calls[2]?.command.slice(3, 5)).toEqual(['--effort', 'max'])
    expect(calls[2]?.command).not.toContain('--model')
  })

  it('derives a name unique against every tmux name the projection already knows', async () => {
    const tmux = fakeTmux({ newSession: () => Promise.resolve() })
    const { projection } = fakeProjection([aSession({ tmuxName: 'garden' })])

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(result.tmuxName).toBe('garden-2')
  })

  it('derives a name unique against a live tmux session the projection has lost track of', async () => {
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: false, exitCode: undefined }]),
      newSession: () => Promise.resolve(),
    })
    const { projection } = fakeProjection([])

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(result.tmuxName).toBe('garden-2')
  })

  it('derives a name unique against both the projection and a live pane it does not know about', async () => {
    // Distinguishes the two taken-name sources: the projection knows 'garden', the live
    // pane list knows 'garden-2'. Dropping either source would let the other name collide.
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden-2', dead: false, exitCode: undefined }]),
      newSession: () => Promise.resolve(),
    })
    const { projection } = fakeProjection([aSession({ tmuxName: 'garden' })])

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden' },
    )

    expect(result.tmuxName).toBe('garden-3')
  })

  it('does not dispatch session-registered when the tmux port throws', async () => {
    const tmux = fakeTmux({ newSession: () => Promise.reject(new Error('tmux is not installed')) })
    const { projection, dispatched } = fakeProjection()

    await expect(
      createSession(
        {
          tmux,
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
        },
        { cwd: '/Users/dev/garden' },
      ),
    ).rejects.toThrow('tmux is not installed')
    expect(dispatched).toEqual([])
  })

  it('records the caller as parent when callerSessionId resolves to a known session', async () => {
    const tmux = fakeTmux({ newSession: () => Promise.resolve() })
    const { projection, current } = fakeProjection([aSession({ id: 'caller', title: 'Caller' })])

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden', callerSessionId: 'caller' },
    )

    expect(result.unknownCaller).toBeUndefined()
    expect(current().ui.placements[result.id]).toEqual({ parent: 'caller' })
    expect(current().ui.swarms[0]?.name).toBe('Caller')
  })

  it('sets unknownCaller instead of throwing when callerSessionId does not resolve', async () => {
    const tmux = fakeTmux({ newSession: () => Promise.resolve() })
    const { projection, dispatched, current } = fakeProjection([])

    const result = await createSession(
      {
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
      },
      { cwd: '/Users/dev/garden', callerSessionId: 'ghost' },
    )

    expect(result.unknownCaller).toBe(true)
    expect(dispatched).toEqual([
      { type: 'session-registered', id: result.id, tmuxName: 'garden', cwd: '/Users/dev/garden' },
    ])
    expect(current().ui.placements).toEqual({})
  })
})

describe('resumeSession', () => {
  const settingsPath = '/home/.garden/claude-settings.json'
  const deadSession = aSession({ id: 'sid-1', cwd: repoDir, tmuxName: 'garden' })

  it('respawns in place when tmux still holds the session', async () => {
    const respawned: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: (request) => {
        respawned.push(request)
        return Promise.resolve()
      },
    })
    const { projection, dispatched } = fakeProjection([deadSession])

    const result = await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(respawned).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        command: ['claude', '--resume', 'sid-1', '--settings', settingsPath],
      },
    ])
    expect(result).toEqual({ id: 'sid-1', tmuxName: 'garden' })
    expect(dispatched).toEqual([
      { type: 'session-registered', id: 'sid-1', tmuxName: 'garden', cwd: repoDir },
    ])
  })

  it('adds --permission-mode bypassPermissions to the respawnPane command when configured', async () => {
    const respawned: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: (request) => {
        respawned.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection([deadSession])

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        permissionMode: 'bypassPermissions',
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(respawned).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        command: [
          'claude',
          '--resume',
          'sid-1',
          '--permission-mode',
          'bypassPermissions',
          '--settings',
          settingsPath,
        ],
      },
    ])
  })

  it('adds --model and --effort to the resume command', async () => {
    const respawned: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: (request) => {
        respawned.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection([deadSession])

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1', model: 'opus', effort: 'xhigh' },
    )

    expect(respawned).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        command: [
          'claude',
          '--resume',
          'sid-1',
          '--model',
          'opus',
          '--effort',
          'xhigh',
          '--settings',
          settingsPath,
        ],
      },
    ])
  })

  it('puts every token of a multi-token claudeCommand ahead of --resume', async () => {
    const respawned: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: (request) => {
        respawned.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection([deadSession])

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['tsx', 'scripts/fake-claude.ts']),
      },
      { id: 'sid-1' },
    )

    expect(respawned).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        command: ['tsx', 'scripts/fake-claude.ts', '--resume', 'sid-1', '--settings', settingsPath],
      },
    ])
  })

  it('adds --permission-mode bypassPermissions to the fresh-newSession command when configured', async () => {
    const created: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([]),
      newSession: (request) => {
        created.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection([deadSession])

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        permissionMode: 'bypassPermissions',
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(created).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        port: 4310,
        sessionId: 'sid-1',
        command: [
          'claude',
          '--resume',
          'sid-1',
          '--permission-mode',
          'bypassPermissions',
          '--settings',
          settingsPath,
        ],
      },
    ])
  })

  it('creates a fresh tmux session when tmux no longer holds the recorded name', async () => {
    const created: unknown[] = []
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([]),
      newSession: (request) => {
        created.push(request)
        return Promise.resolve()
      },
    })
    const { projection, dispatched } = fakeProjection([deadSession])

    const result = await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(created).toEqual([
      {
        name: 'garden',
        cwd: repoDir,
        port: 4310,
        sessionId: 'sid-1',
        command: ['claude', '--resume', 'sid-1', '--settings', settingsPath],
      },
    ])
    expect(result).toEqual({ id: 'sid-1', tmuxName: 'garden' })
    expect(dispatched).toEqual([
      { type: 'session-registered', id: 'sid-1', tmuxName: 'garden', cwd: repoDir },
    ])
  })

  it('derives a fresh name unique against a live tmux session the projection has lost track of', async () => {
    const staleSession = aSession({
      id: 'sid-1',
      cwd: repoDir,
      tmuxName: 'garden-old',
    })
    const created: unknown[] = []
    const tmux = fakeTmux({
      // Matches the issue's exact repro: a dead pane kept alive by remain-on-exit still
      // holds the name. Filtering dead panes out of the taken set must not resurface it.
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      newSession: (request) => {
        created.push(request)
        return Promise.resolve()
      },
    })
    const { projection } = fakeProjection([staleSession])

    const result = await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(result.tmuxName).toBe('garden-2')
    expect(created).toEqual([
      {
        name: 'garden-2',
        cwd: repoDir,
        port: 4310,
        sessionId: 'sid-1',
        command: ['claude', '--resume', 'sid-1', '--settings', settingsPath],
      },
    ])
  })

  it.each([
    ['the dead pane', [{ session: 'removed', dead: true, exitCode: 0 }], 'removed'],
    ['a new tmux session', [], 'garden'],
  ])(
    'resumes in the main checkout through %s when the recorded directory is gone, and says so',
    async (_label, panes, tmuxName) => {
      const missing = join(repoDir, '.worktrees', 'removed')
      const started: { name: string; cwd: string }[] = []
      const start = ({ name, cwd }: { name: string; cwd: string }) => {
        started.push({ name, cwd })
        return Promise.resolve()
      }
      const launchedIn: string[] = []
      const harness = fakeClaudeHarness(settingsPath, () => ['claude'])
      const { projection, dispatched } = fakeProjection([
        aSession({ id: 'sid-1', cwd: missing, repoRoot: null, tmuxName: 'removed' }),
      ])

      const result = await resumeSession(
        {
          git: {
            repoRoot: () => Promise.resolve(repoDir),
            isBareRepository: () => Promise.resolve(false),
          },
          tmux: fakeTmux({
            listPanes: () => Promise.resolve(panes),
            respawnPane: start,
            newSession: start,
          }),
          projection,
          serverPort: 4310,
          harness: {
            ...harness,
            resumeCommand: (request) => {
              launchedIn.push(request.cwd)
              return harness.resumeCommand(request)
            },
          },
        },
        { id: 'sid-1' },
      )

      expect(started).toEqual([{ name: tmuxName, cwd: repoDir }])
      expect(launchedIn).toEqual([repoDir])
      expect(result).toEqual({
        id: 'sid-1',
        tmuxName,
        cwdFallback: { missing, used: repoDir },
      })
      expect(dispatched).toEqual([
        { type: 'session-registered', id: 'sid-1', tmuxName, cwd: repoDir },
      ])
    },
  )

  it('starts nothing when the recorded directory is gone and no main checkout is found', async () => {
    const missing = join(scratch, 'gone')
    const { projection, dispatched } = fakeProjection([
      aSession({ id: 'sid-1', cwd: missing, repoRoot: null, tmuxName: null }),
    ])

    await expect(
      resumeSession(
        {
          git: unusedGit,
          tmux: fakeTmux(),
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness(settingsPath, () => ['claude']),
        },
        { id: 'sid-1' },
      ),
    ).rejects.toThrow(missing)
    expect(dispatched).toEqual([])
  })

  it('does not dispatch when the in-place mechanism throws', async () => {
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: () => Promise.reject(new Error('tmux is not installed')),
    })
    const { projection, dispatched } = fakeProjection([deadSession])

    await expect(
      resumeSession(
        {
          git: unusedGit,
          tmux,
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness(settingsPath, () => ['claude']),
        },
        { id: 'sid-1' },
      ),
    ).rejects.toThrow('tmux is not installed')
    expect(dispatched).toEqual([])
  })

  it('does not dispatch when the fresh-session mechanism throws', async () => {
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([]),
      newSession: () => Promise.reject(new Error('tmux is not installed')),
    })
    const { projection, dispatched } = fakeProjection([deadSession])

    await expect(
      resumeSession(
        {
          git: unusedGit,
          tmux,
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness(settingsPath, () => ['claude']),
        },
        { id: 'sid-1' },
      ),
    ).rejects.toThrow('tmux is not installed')
    expect(dispatched).toEqual([])
  })

  it("clears archived on the resumed session's top-level swarm", async () => {
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: () => Promise.resolve(),
    })
    let overlay: OverlayState = {
      ...emptyOverlay,
      ui: { ...emptyOverlay.ui, swarms: [{ id: 'swarm-1', name: 'A swarm', archived: true }] },
    }
    const { projection } = fakeProjection([deadSession], {
      uiState: () => ({ ...baseUiState, swarms: [...overlay.ui.swarms] }),
      placementOf: () => ({ swarmId: 'swarm-1', topLevelSwarmId: 'swarm-1' }),
      updateOverlay: (mutate) => {
        overlay = mutate(overlay)
        return overlay
      },
    })

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(overlay.ui.swarms).toEqual([{ id: 'swarm-1', name: 'A swarm', archived: false }])
  })

  it('leaves archived untouched when resuming a session with no swarm, or in a non-archived swarm', async () => {
    const tmux = fakeTmux({
      listPanes: () => Promise.resolve([{ session: 'garden', dead: true, exitCode: 1 }]),
      respawnPane: () => Promise.resolve(),
    })
    const { projection: soloProjection } = fakeProjection([deadSession])

    // No swarm at all: placementOf's default ("no placement") short-circuits before
    // uiState()/updateOverlay are ever called, so nothing needs overriding.
    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection: soloProjection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    let overlay: OverlayState = {
      ...emptyOverlay,
      ui: { ...emptyOverlay.ui, swarms: [{ id: 'swarm-1', name: 'A swarm', archived: false }] },
    }
    const overlayWrites: OverlayState[] = []
    const { projection: memberProjection } = fakeProjection([deadSession], {
      uiState: () => ({ ...baseUiState, swarms: [...overlay.ui.swarms] }),
      placementOf: () => ({ swarmId: 'swarm-1', topLevelSwarmId: 'swarm-1' }),
      updateOverlay: (mutate) => {
        const next = mutate(overlay)
        overlayWrites.push(next)
        overlay = next
        return next
      },
    })

    await resumeSession(
      {
        git: unusedGit,
        tmux,
        projection: memberProjection,
        serverPort: 4310,
        harness: fakeClaudeHarness(settingsPath, () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(overlayWrites).toEqual([])
    expect(overlay.ui.swarms).toEqual([{ id: 'swarm-1', name: 'A swarm', archived: false }])
  })

  it('throws for an id the projection does not know', async () => {
    const tmux = fakeTmux()
    const { projection } = fakeProjection([])

    await expect(
      resumeSession(
        {
          git: unusedGit,
          tmux,
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness(settingsPath, () => ['claude']),
        },
        { id: 'nope' },
      ),
    ).rejects.toThrow('no such session: nope')
  })

  function killAs(callerSessionId: string | undefined, target: string) {
    const killed: string[] = []
    const { projection, dispatched } = fakeProjection([
      aSession({ id: 'caller', tmuxName: 'caller' }),
      aSession({ id: 'child', tmuxName: 'child', parent: 'caller' }),
      aSession({ id: 'grandchild', tmuxName: 'grandchild', parent: 'child' }),
      aSession({ id: 'other', tmuxName: 'other', sessionName: 'other-name' }),
    ])
    const tmux = fakeTmux({
      killSession: (name) => {
        killed.push(name)
        return Promise.resolve()
      },
    })
    const result = killSession(
      { tmux, projection, serverPort: 4310, harness: fakeClaudeHarness('/x', () => ['claude']) },
      { id: target, ...(callerSessionId === undefined ? {} : { callerSessionId }) },
    )
    return { result, killed, dispatched }
  }

  it("kills the caller's own child", async () => {
    const { result, killed } = killAs('caller', 'child')

    await result

    expect(killed).toEqual(['child'])
  })

  it.each([
    ['another session by id', 'other', 'other'],
    ['another session by name', 'other-name', 'other'],
    ['a grandchild', 'grandchild', 'grandchild'],
    ['itself', 'caller', 'caller'],
  ])('refuses a caller killing %s without touching it', async (_, target, resolved) => {
    const { result, killed, dispatched } = killAs('caller', target)

    await expect(result).rejects.toThrow(`session ${resolved} is not a child`)
    expect(killed).toEqual([])
    expect(dispatched).toEqual([])
  })

  it('kills any session when there is no caller', async () => {
    const { result, killed } = killAs(undefined, 'other')

    await result

    expect(killed).toEqual(['other'])
  })
})

describe('killSession', () => {
  it('kills the tmux session and unregisters its name', async () => {
    const killed: string[] = []
    const tmux = fakeTmux({
      killSession: (name) => {
        killed.push(name)
        return Promise.resolve()
      },
    })
    const { projection, dispatched } = fakeProjection([
      aSession({ id: 'sid-1', tmuxName: 'garden' }),
    ])

    await killSession(
      { tmux, projection, serverPort: 4310, harness: fakeClaudeHarness('/x', () => ['claude']) },
      { id: 'sid-1' },
    )

    expect(killed).toEqual(['garden'])
    expect(dispatched).toEqual([{ type: 'session-unregistered', id: 'sid-1' }])
  })

  it('leaves no entry for the session in the store or in the projection', async () => {
    const { store, written } = fakeStore()
    const projection = createProjection(store)
    for (const [id, tmuxName] of [
      ['sid-1', 'garden'],
      ['sid-2', 'other'],
    ] as const) {
      projection.dispatch({ type: 'session-registered', id, tmuxName, cwd: '/Users/dev/garden' })
    }

    await killSession(
      {
        tmux: fakeTmux({ killSession: () => Promise.resolve() }),
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/x', () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(written().tmuxNames).toEqual({ 'sid-2': 'other' })
    expect(projection.sessions().find((s) => s.id === 'sid-1')?.tmuxName).toBeNull()
  })

  it('clears the alert from the overlay and the session', async () => {
    const { store, written } = fakeStore()
    const projection = createProjection(store)
    projection.dispatch({
      type: 'session-registered',
      id: 'sid-1',
      tmuxName: 'garden',
      cwd: '/Users/dev/garden',
    })
    raiseSessionAlert({ projection }, 'sid-1', 'stuck', 100)

    await killSession(
      {
        tmux: fakeTmux({ killSession: () => Promise.resolve() }),
        projection,
        serverPort: 4310,
        harness: fakeClaudeHarness('/x', () => ['claude']),
      },
      { id: 'sid-1' },
    )

    expect(written().alerts).toEqual([])
    expect(projection.sessions().find((s) => s.id === 'sid-1')?.alert).toBeNull()
  })

  it('keeps the alert when tmux fails to kill the session', async () => {
    const { store, written } = fakeStore()
    const projection = createProjection(store)
    projection.dispatch({
      type: 'session-registered',
      id: 'sid-1',
      tmuxName: 'garden',
      cwd: '/Users/dev/garden',
    })
    const alert = raiseSessionAlert({ projection }, 'sid-1', 'stuck', 100)

    await expect(
      killSession(
        {
          tmux: fakeTmux({ killSession: () => Promise.reject(new Error('tmux down')) }),
          projection,
          serverPort: 4310,
          harness: fakeClaudeHarness('/x', () => ['claude']),
        },
        { id: 'sid-1' },
      ),
    ).rejects.toThrow('tmux down')

    expect(written().alerts).toHaveLength(1)
    expect(projection.sessions().find((s) => s.id === 'sid-1')?.alert).toEqual(alert)
  })

  it('does not call tmux when the session already has no tmux name', async () => {
    const tmux = fakeTmux({ killSession: () => Promise.reject(new Error('should not be called')) })
    const { projection } = fakeProjection([aSession({ id: 'sid-1', tmuxName: null })])

    await expect(
      killSession(
        { tmux, projection, serverPort: 4310, harness: fakeClaudeHarness('/x', () => ['claude']) },
        { id: 'sid-1' },
      ),
    ).resolves.toBeUndefined()
  })

  it('throws for an id the projection does not know', async () => {
    const tmux = fakeTmux()
    const { projection } = fakeProjection([])

    await expect(
      killSession(
        { tmux, projection, serverPort: 4310, harness: fakeClaudeHarness('/x', () => ['claude']) },
        { id: 'nope' },
      ),
    ).rejects.toThrow('no such session: nope')
  })
})

describe('launch preparation', () => {
  it('prepares persistence before tmux and rolls it back without a projected orphan if tmux fails', async () => {
    const { projection, dispatched } = fakeProjection()
    const calls: string[] = []
    await expect(
      createSession(
        {
          projection,
          serverPort: 4311,
          tmux: fakeTmux({
            newSession: () => {
              calls.push('tmux')
              return Promise.reject(new Error('failed'))
            },
          }),
          harness: {
            spawnCommand: () => ['codex'],
            resumeCommand: () => ['codex'],
            beforeLaunch: () => {
              calls.push('prepare')
              return {
                rollback: () => {
                  calls.push('rollback')
                },
                registrationStatus: () => ({ status: 'waiting', reason: null }),
              }
            },
          },
        },
        { cwd: '/repo' },
      ),
    ).rejects.toThrow('failed')
    expect(calls).toEqual(['prepare', 'tmux', 'rollback'])
    expect(dispatched).toEqual([])
  })

  it('registers after success without overriding a status-bearing hook observed during launch', async () => {
    const { projection, dispatched } = fakeProjection()
    await createSession(
      {
        projection,
        serverPort: 4311,
        tmux: fakeTmux({ newSession: () => Promise.resolve() }),
        harness: {
          spawnCommand: () => ['codex'],
          resumeCommand: () => ['codex'],
          initialStatus: { status: 'waiting', reason: null },
          beforeLaunch: () => ({ rollback: () => undefined, registrationStatus: () => undefined }),
        },
      },
      { cwd: '/repo' },
    )
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).not.toHaveProperty('reported')
  })
})

describe('resume binding freshness', () => {
  it('builds the resume command after asynchronous pane discovery and launch preparation', async () => {
    const { projection } = fakeProjection([
      aSession({ id: 'garden', cwd: repoDir, tmuxName: 'held', liveness: 'dead' }),
    ])
    let currentNative = 'old'
    let release:
      ((panes: { session: string; dead: boolean; exitCode: undefined }[]) => void) | undefined
    let entered: (() => void) | undefined
    const discovering = new Promise<void>((resolve) => {
      entered = resolve
    })
    const launched: unknown[] = []
    const pending = resumeSession(
      {
        git: unusedGit,
        projection,
        serverPort: 4311,
        tmux: fakeTmux({
          listPanes: () => {
            entered!()
            return new Promise((resolve) => {
              release = resolve
            })
          },
          respawnPane: (request) => {
            launched.push(request.command)
            return Promise.resolve()
          },
        }),
        harness: {
          spawnCommand: () => [],
          resumeCommand: () => ['codex', 'resume', currentNative],
          beforeLaunch: () => {
            currentNative = 'prepared'
            return { rollback: () => undefined, registrationStatus: () => undefined }
          },
        },
      },
      { id: 'garden' },
    )
    await discovering
    currentNative = 'new'
    release!([{ session: 'held', dead: true, exitCode: undefined }])
    await pending
    expect(launched).toEqual([['codex', 'resume', 'prepared']])
  })
  it('rolls launch preparation back if building the resume command fails', async () => {
    const { projection, dispatched } = fakeProjection([
      aSession({ id: 'garden', cwd: repoDir, liveness: 'dead' }),
    ])
    let rolledBack = false
    await expect(
      resumeSession(
        {
          git: unusedGit,
          projection,
          serverPort: 4311,
          tmux: fakeTmux(),
          harness: {
            spawnCommand: () => [],
            resumeCommand: () => {
              throw new Error('bad launch options')
            },
            beforeLaunch: () => ({
              rollback: () => {
                rolledBack = true
              },
              registrationStatus: () => undefined,
            }),
          },
        },
        { id: 'garden' },
      ),
    ).rejects.toThrow('bad launch options')
    expect(rolledBack).toBe(true)
    expect(dispatched).toEqual([])
  })
})

describe('session message delivery', () => {
  it('uses the live pending pane only when the harness asks for its first-prompt fallback', async () => {
    const { projection } = fakeProjection([
      aSession({ id: 'garden', tmuxName: 'pane', liveness: 'live' }),
    ])
    const sent: unknown[] = []
    const deps = {
      projection,
      serverPort: 4311,
      tmux: fakeTmux({
        listPanes: () => Promise.resolve([{ session: 'pane', dead: false, exitCode: undefined }]),
        submitMessage: (name, message) => {
          sent.push([name, message])
          return Promise.resolve()
        },
      }),
      harness: {
        spawnCommand: () => [],
        resumeCommand: () => [],
        sendMessage: (_id: string, _message: string, pending: () => Promise<void>) => pending(),
      },
    }
    await sendSessionMessage(deps, 'garden', { message: 'first prompt' })
    expect(sent).toEqual([['pane', '[Message from external shell]\n\nfirst prompt']])
  })
  it('refuses an exited session before its conversation can queue the message', async () => {
    const { projection } = fakeProjection([aSession({ id: 'garden', tmuxName: 'pane' })])
    const queued: string[] = []
    const deps = {
      projection,
      serverPort: 4311,
      tmux: fakeTmux({
        listPanes: () => Promise.resolve([{ session: 'pane', dead: true, exitCode: 0 }]),
      }),
      harness: {
        spawnCommand: () => [],
        resumeCommand: () => [],
        sendMessage: (_id: string, message: string) => {
          queued.push(message)
          return Promise.resolve()
        },
      },
    }
    const sending = sendSessionMessage(deps, 'pane', { message: 'hello' })
    await expect(sending).rejects.toBeInstanceOf(SessionMessagingError)
    await expect(sending).rejects.toThrow('`garden resume garden` starts it again')
    expect(queued).toEqual([])
  })
  it('rejects sending a first prompt to a dead pending pane and rejects unsupported harnesses', async () => {
    const { projection } = fakeProjection([aSession({ id: 'garden', liveness: 'dead' })])
    const deps = {
      projection,
      serverPort: 4311,
      tmux: fakeTmux(),
      harness: fakeClaudeHarness('/settings', () => ['claude']),
    }
    await expect(sendSessionMessage(deps, 'garden', { message: 'hello' })).rejects.toThrow(
      'not supported by the selected harness',
    )
    await expect(
      sendSessionMessage(
        {
          ...deps,
          harness: {
            ...deps.harness,
            sendMessage: (_id: string, _message: string, pending: () => Promise<void>) => pending(),
          },
        },
        'garden',
        { message: 'hello' },
      ),
    ).rejects.toThrow('`garden resume garden` starts it again')
  })
})
