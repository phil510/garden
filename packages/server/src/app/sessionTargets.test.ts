import type { SessionState } from '@garden/shared'
import { aSession } from '@garden/shared/fixtures'
import { describe, expect, it, vi } from 'vitest'
import { AmbiguousSessionNameError, SessionNotFoundError } from './errors.js'
import type { LiveHarnessSession, TmuxPaneFact } from './ports.js'
import { resolveSession, resolveSessionTarget } from './sessionTargets.js'

const aPane = (session: string, pid: number): TmuxPaneFact => ({
  session,
  pid,
  dead: false,
  exitCode: undefined,
})

const aLive = (
  name: string,
  tmuxName: string | undefined,
  processPath: number[],
  overrides: Partial<LiveHarnessSession> = {},
): LiveHarnessSession => ({
  name,
  tmuxName,
  processPath,
  cwd: '/live',
  reachable: true,
  ...overrides,
})

/** A harness that publishes its live sessions, as Claude does. */
function claude(sessions: SessionState[], panes: TmuxPaneFact[], live: LiveHarnessSession[]) {
  return {
    projection: { sessions: () => sessions },
    tmux: { listPanes: vi.fn(() => Promise.resolve(panes)) },
    harness: { readLiveSessions: vi.fn(() => Promise.resolve(live)) },
  }
}

const one = aSession({ id: 'id-1', tmuxName: 'garden-1', cwd: '/one', sessionName: 'stale' })
const two = aSession({ id: 'id-2', tmuxName: 'garden-2', cwd: '/two' })
const panes = [aPane('garden-1', 100), aPane('garden-2', 200)]

describe('resolveSessionTarget', () => {
  it.each([
    ['a UUID', 'id-1'],
    ['a tmux name', 'garden-1'],
    ['the current Claude name', 'Fix login'],
  ])('accepts %s', async (_case, target) => {
    const deps = claude([one, two], panes, [
      aLive('Fix login', 'garden-1', [100, 1]),
      aLive('two', 'garden-2', [200, 1]),
    ])
    expect((await resolveSessionTarget(deps, target)).id).toBe('id-1')
  })

  it.each(['stale', 'garden', 'Garden-1', 'Fix', ''])('does not match %j', async (target) => {
    const deps = claude([one, two], panes, [aLive('Fix login', 'garden-1', [100, 1])])
    await expect(resolveSessionTarget(deps, target)).rejects.toBeInstanceOf(SessionNotFoundError)
  })

  it('ignores a name the projection left on another row after a conversation was cleared', async () => {
    const cleared = aSession({ id: 'ghost', tmuxName: null, sessionName: 'Fix login' })
    const deps = claude([cleared, one], panes, [aLive('Fix login', 'garden-1', [100, 1])])
    expect((await resolveSessionTarget(deps, 'Fix login')).id).toBe('id-1')
  })

  it('settles a UUID without reading tmux or the harness', async () => {
    const deps = claude([one], panes, [])
    await resolveSessionTarget(deps, 'id-1')
    expect(deps.tmux.listPanes).not.toHaveBeenCalled()
    expect(deps.harness.readLiveSessions).not.toHaveBeenCalled()
  })

  it("refuses one session's tmux name that is another's Claude name, listing both", async () => {
    const deps = claude([two, one], panes, [
      aLive('first', 'garden-1', [100, 1]),
      aLive('garden-1', 'garden-2', [200, 1]),
    ])
    const error: unknown = await resolveSessionTarget(deps, 'garden-1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AmbiguousSessionNameError)
    expect((error as Error).message.split('\n').slice(1)).toEqual([
      '  id-1  garden-1  /one',
      '  id-2  garden-2  /two',
    ])
  })

  it('refuses a name that also belongs to a session outside garden', async () => {
    const deps = claude([one], panes, [
      aLive('Fix login', 'garden-1', [100, 1]),
      aLive('Fix login', undefined, [900, 1]),
    ])
    await expect(resolveSessionTarget(deps, 'Fix login')).rejects.toThrow(
      'outside garden  -  /live',
    )
  })

  it('does not find a name that only a session outside garden has', async () => {
    const deps = claude([one], panes, [aLive('elsewhere', 'garden-1', [900, 1])])
    await expect(resolveSessionTarget(deps, 'elsewhere')).rejects.toThrow(
      'no such session: elsewhere (a session outside garden has that name)',
    )
  })

  it('finds only UUIDs and tmux names when the harness publishes no live sessions', async () => {
    const deps = { ...claude([one, two], [], []), harness: {} }
    expect((await resolveSessionTarget(deps, 'garden-1')).id).toBe('id-1')
    await expect(resolveSessionTarget(deps, 'stale')).rejects.toBeInstanceOf(SessionNotFoundError)
  })
})

describe('resolveSession', () => {
  const deliveryOf = async (live: LiveHarnessSession[], from = panes) =>
    (await resolveSession(claude([one, two], from, live), 'id-1')).delivery

  it('returns the identifiers, directory and status with the name to send to', async () => {
    const live = [aLive('Fix login', 'garden-1', [100, 1])]
    expect(await resolveSession(claude([one], panes, live), 'garden-1')).toEqual({
      id: 'id-1',
      tmuxName: 'garden-1',
      cwd: '/one',
      status: one.status,
      delivery: { type: 'send-message', name: 'Fix login' },
    })
  })

  it('finds the session behind a wrapper command', async () => {
    expect(await deliveryOf([aLive('wrapped', 'garden-1', [102, 101, 100, 1])])).toEqual({
      type: 'send-message',
      name: 'wrapped',
    })
  })

  it('prefers the session over one started from inside it', async () => {
    const live = [
      aLive('nested', 'garden-1', [150, 120, 100, 1]),
      aLive('outer', 'garden-1', [100, 1]),
    ]
    expect(await deliveryOf(live)).toEqual({ type: 'send-message', name: 'outer' })
  })

  it('does not take a session with the same tmux name on another server', async () => {
    expect(await deliveryOf([aLive('other', 'garden-1', [900, 1])])).toMatchObject({
      type: 'unreachable',
      reason: expect.stringContaining('not registered') as string,
    })
  })

  it.each([
    ['has no live pane', [], [], 'not running in garden'],
    [
      'has lost its messaging socket',
      panes,
      [aLive('a', 'garden-1', [100, 1], { reachable: false })],
      'messaging socket',
    ],
    [
      'shares its name with another live session',
      panes,
      [aLive('a', 'garden-1', [100, 1]), aLive('a', undefined, [900, 1])],
      '[ref] from the ListAgents row for tmux session garden-1',
    ],
  ])('is unreachable when it %s', async (_case, from, live, reason) => {
    expect(await deliveryOf(live, from)).toMatchObject({
      type: 'unreachable',
      reason: expect.stringContaining(reason) as string,
    })
  })

  it('names garden send when the harness takes messages through garden', async () => {
    const deps = {
      ...claude([one], panes, []),
      harness: { sendMessage: () => Promise.resolve(undefined) },
    }
    expect((await resolveSession(deps, 'garden-1')).delivery).toEqual({ type: 'garden-send' })
  })
})
