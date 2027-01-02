import type { ResolveSessionResponse, SessionState } from '@garden/shared'
import { AmbiguousSessionNameError, SessionNotFoundError } from './errors.js'
import type { HarnessPort, LiveHarnessSession, TmuxPaneFact, TmuxPort } from './ports.js'
import type { Projection } from './projection.js'

export interface SessionTargetDeps {
  readonly projection: Pick<Projection, 'sessions'>
  readonly tmux: Pick<TmuxPort, 'listPanes'>
  readonly harness: Pick<HarnessPort, 'readLiveSessions' | 'sendMessage'>
}

const livePane = (session: SessionState, panes: readonly TmuxPaneFact[]) =>
  panes.find((pane) => pane.session === session.tmuxName && !pane.dead)

/**
 * The harness session running as `pane`'s process. Names and pane ids repeat across tmux
 * sockets, so the process tree decides; the closest descendant wins because a harness started
 * from inside a session reports the same pane.
 */
function harnessSessionIn(
  pane: TmuxPaneFact | undefined,
  live: readonly LiveHarnessSession[],
): LiveHarnessSession | undefined {
  if (pane?.pid === undefined) return undefined
  const { pid, session } = pane
  return live
    .filter((entry) => entry.tmuxName === session && entry.processPath.includes(pid))
    .sort((a, b) => a.processPath.indexOf(pid) - b.processPath.indexOf(pid))[0]
}

const describeCandidate = (session: SessionState) =>
  `${session.id}  ${session.tmuxName ?? '-'}  ${session.cwd}`

/**
 * The one session `target` names: a Garden UUID, a tmux name, or a harness session name, each
 * matched exactly. A UUID is settled first and reads neither tmux nor the harness, so it keeps
 * working when those don't. Harness sessions outside garden still count as candidates: a name
 * that also means one of them isn't safe to act on.
 */
export async function resolveSessionTarget(
  deps: SessionTargetDeps,
  target: string,
): Promise<SessionState> {
  const exactId = deps.projection.sessions().find((candidate) => candidate.id === target)
  if (exactId !== undefined) return exactId
  if (target === '') throw new SessionNotFoundError('no such session: empty target')

  const { readLiveSessions } = deps.harness
  let named: (session: SessionState) => boolean = (session) => session.sessionName === target
  let outside: readonly LiveHarnessSession[] = []
  if (readLiveSessions !== undefined) {
    const [panes, live] = await Promise.all([deps.tmux.listPanes(), readLiveSessions()])
    const current = (session: SessionState) => harnessSessionIn(livePane(session, panes), live)
    named = (session) => current(session)?.name === target
    const owned = new Set(deps.projection.sessions().map(current))
    outside = live.filter((entry) => entry.name === target && !owned.has(entry))
  }

  const matches = deps.projection
    .sessions()
    .filter((session) => session.tmuxName === target || named(session))
  if (matches.length === 1 && outside.length === 0) return matches[0]!
  if (matches.length === 0)
    throw new SessionNotFoundError(
      `no such session: ${target}` +
        (outside.length === 0 ? '' : ' (a session outside garden has that name)'),
    )

  const candidates = [
    ...matches.map(describeCandidate).sort(),
    ...outside.map((entry) => `outside garden  ${entry.tmuxName ?? '-'}  ${entry.cwd ?? '-'}`),
  ]
  throw new AmbiguousSessionNameError(
    `${JSON.stringify(target)} matches more than one session; use the UUID of the one you mean:\n` +
      candidates.map((candidate) => `  ${candidate}`).join('\n'),
  )
}

/** How to get a message to `session` right now. */
export async function deliveryTo(
  deps: SessionTargetDeps,
  session: SessionState,
): Promise<ResolveSessionResponse['delivery']> {
  const { readLiveSessions, sendMessage } = deps.harness
  const unreachable = (reason: string) => ({ type: 'unreachable', reason }) as const

  const pane = livePane(session, await deps.tmux.listPanes())
  if (pane === undefined)
    return unreachable(
      `it is not running in garden; \`garden resume ${session.id}\` starts it again`,
    )
  if (sendMessage !== undefined) return { type: 'garden-send' }

  const live = (await readLiveSessions?.()) ?? []
  const entry = harnessSessionIn(pane, live)
  if (entry === undefined)
    return unreachable('it has not registered for messages; retry if it has just started')
  if (!entry.reachable) return unreachable('its messaging socket is missing')
  if (live.filter(({ name }) => name === entry.name).length > 1)
    return unreachable(
      `another live session is also named ${JSON.stringify(entry.name)}; take the [ref] from the ListAgents row for tmux session ${pane.session}`,
    )
  return { type: 'send-message', name: entry.name }
}

/** Which session `target` names, and how to get a message to it right now. */
export async function resolveSession(
  deps: SessionTargetDeps,
  target: string,
): Promise<ResolveSessionResponse> {
  const session = await resolveSessionTarget(deps, target)
  const { id, tmuxName, cwd, status } = session
  return { id, tmuxName, cwd, status, delivery: await deliveryTo(deps, session) }
}
