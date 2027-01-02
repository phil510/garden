import { randomUUID } from 'node:crypto'
import type {
  EffortLevel,
  ResumeSessionResponse,
  SendSessionMessageRequest,
  SessionState,
} from '@garden/shared'
import type { PermissionMode } from '../config.js'
import { withoutAlert } from '../domain/alerts.js'
import { deriveTmuxName } from '../domain/tmuxName.js'
import { NotCallersChildError, SessionNotFoundError, SessionMessagingError } from './errors.js'
import type { GitPort, HarnessPort, TmuxPaneFact, TmuxPort } from './ports.js'
import type { Projection } from './projection.js'
import { resumeDirectory } from './resumeDirectory.js'
import { resolveSessionTarget } from './sessionTargets.js'
import { recordSpawn, setArchived } from './swarms.js'

export { SessionNotFoundError } from './errors.js'

export interface CreateSessionRequest {
  readonly cwd: string
  readonly callerSessionId?: string
  readonly model?: string
  readonly effort?: EffortLevel
  /** First prompt for the harness to run on its first turn. Spawn-only: never sent on resume. */
  readonly prompt?: string
}

export interface CreateSessionResult {
  readonly id: string
  readonly tmuxName: string
  readonly sessionName?: string
  /** Set when `callerSessionId` was forwarded but doesn't name a session garden knows
   *  about. */
  readonly unknownCaller?: boolean
}

export interface ResumeSessionRequest {
  readonly id: string
  readonly model?: string
  readonly effort?: EffortLevel
}

export interface KillSessionRequest {
  readonly id: string
  /** The session asking. Absent for a person at a shell or the web console, who may kill anything. */
  readonly callerSessionId?: string
}

export interface SessionsDeps {
  readonly tmux: TmuxPort
  readonly projection: Projection
  readonly serverPort: number
  readonly harness: Pick<
    HarnessPort,
    'spawnCommand' | 'resumeCommand' | 'initialStatus' | 'beforeLaunch' | 'sendMessage'
  >
  readonly permissionMode?: PermissionMode
}

export interface ResumeSessionDeps extends SessionsDeps {
  readonly git: Pick<GitPort, 'repoRoot' | 'isBareRepository'>
}

export function findSession(projection: Projection, id: string): SessionState {
  const session = projection.sessions().find((candidate) => candidate.id === id)
  if (session === undefined) throw new SessionNotFoundError(`no such session: ${id}`)
  return session
}

/** Reserve persisted mappings as well as current pane names. An expired row can return
 *  on a transcript write and must not pick up another session's pane via its old name. */
function takenTmuxNames(
  projection: Projection,
  panes: readonly TmuxPaneFact[],
  excludeId?: string,
): string[] {
  return [
    ...Object.entries(projection.overlay().tmuxNames)
      .filter(([id]) => id !== excludeId)
      .map(([, name]) => name),
    ...panes.map((pane) => pane.session),
  ]
}

/**
 * Mints a session id, chooses an available tmux name and starts the harness before the
 * session is registered — a tmux failure must never produce a session with no
 * process behind it.
 */
export async function createSession(
  deps: SessionsDeps,
  request: CreateSessionRequest,
): Promise<CreateSessionResult> {
  const { tmux, projection, serverPort, harness, permissionMode } = deps

  const panes = await tmux.listPanes()
  const takenNames = takenTmuxNames(projection, panes)
  const id = randomUUID()
  const tmuxName = deriveTmuxName(request.cwd, takenNames)

  const launchRequest = {
    id,
    cwd: request.cwd,
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
  }
  const release = projection.retainSession(id)
  let name: { sessionName?: string }
  try {
    const command = harness.spawnCommand(launchRequest)
    const launch = harness.beforeLaunch?.(launchRequest)
    try {
      await tmux.newSession({
        name: tmuxName,
        cwd: request.cwd,
        port: serverPort,
        sessionId: id,
        command,
      })
    } catch (error) {
      launch?.rollback()
      throw error
    }
    const reported = launch === undefined ? harness.initialStatus : launch.registrationStatus()
    name = launch?.sessionName === undefined ? {} : { sessionName: launch.sessionName }

    projection.dispatch({
      type: 'session-registered',
      id,
      tmuxName,
      cwd: request.cwd,
      ...name,
      ...(reported === undefined ? {} : { reported }),
    })
  } finally {
    release()
  }

  const result = { id, tmuxName, ...name }
  if (request.callerSessionId === undefined) return result

  const callerTitle =
    projection.sessions().find((session) => session.id === request.callerSessionId)?.title ?? null
  try {
    recordSpawn({ projection }, { callerId: request.callerSessionId, childId: id, callerTitle })
  } catch (error) {
    if (!(error instanceof SessionNotFoundError)) throw error
    return { ...result, unknownCaller: true }
  }
  return result
}

/** If the resumed session resolves to a top-level swarm that is currently archived, clears
 *  that flag so the swarm returns to the main list — the other half of "resuming a member
 *  un-finishes its swarm" (the all-members-dead half needs no server change, since that's a
 *  pure function of liveness the client already recomputes). Reuses `setArchived`'s write
 *  rather than duplicating it; only called once the swarm is confirmed to exist and be
 *  archived, so it never hits that function's not-found throw. */
function unarchiveResumedSwarm(deps: SessionsDeps, sessionId: string): void {
  const swarmId = deps.projection.placementOf(sessionId)?.topLevelSwarmId
  if (swarmId === undefined) return
  const swarm = deps.projection.uiState().swarms.find((candidate) => candidate.id === swarmId)
  if (swarm?.archived === true) setArchived(deps, swarmId, false)
}

/**
 * Resumes a dead session by whichever mechanism fits: `respawn-pane` in place when
 * tmux still holds the session (a dead pane kept by `remain-on-exit`), otherwise a
 * fresh tmux session. Both start in the recorded cwd, or in the directory standing in for one
 * that is gone. The session id never changes either way.
 */
export async function resumeSession(
  deps: ResumeSessionDeps,
  request: ResumeSessionRequest,
): Promise<ResumeSessionResponse> {
  const { git, tmux, projection, serverPort, harness, permissionMode } = deps
  const session = resolveSessionTarget(projection.sessions(), request.id)
  const { id } = session
  const release = projection.retainSession(id)
  try {
    const cwd = await resumeDirectory(git, session)
    const launchRequest = {
      id,
      cwd,
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.effort === undefined ? {} : { effort: request.effort }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
    }
    const panes = await tmux.listPanes()
    const priorName = session.tmuxName

    const launch = harness.beforeLaunch?.(launchRequest)
    const reusePane = priorName !== null && panes.some((pane) => pane.session === priorName)
    const tmuxName = reusePane
      ? priorName
      : deriveTmuxName(cwd, takenTmuxNames(projection, panes, id))
    try {
      const command = harness.resumeCommand(launchRequest)
      if (reusePane) await tmux.respawnPane({ name: tmuxName, cwd, command })
      else
        await tmux.newSession({
          name: tmuxName,
          cwd,
          port: serverPort,
          sessionId: session.id,
          command,
        })
    } catch (error) {
      launch?.rollback()
      throw error
    }
    const reported = launch === undefined ? harness.initialStatus : launch.registrationStatus()
    const name = launch?.sessionName === undefined ? {} : { sessionName: launch.sessionName }
    projection.dispatch({
      type: 'session-registered',
      id,
      tmuxName,
      cwd,
      ...name,
      ...(reported === undefined ? {} : { reported }),
    })
    unarchiveResumedSwarm(deps, id)
    if (cwd === session.cwd) return { id, tmuxName }
    return { id, tmuxName, cwdFallback: { missing: session.cwd, used: cwd } }
  } finally {
    release()
  }
}

/**
 * Kills the tmux session and unregisters its name, so the session reads `dead` with no tmux
 * name straight away rather than after the next tmux snapshot. A deliberate kill also clears
 * the session's alert; a session that dies on its own keeps it.
 */
export async function killSession(deps: SessionsDeps, request: KillSessionRequest): Promise<void> {
  const { tmux, projection } = deps
  const session = resolveSessionTarget(projection.sessions(), request.id)
  const { id } = session
  if (request.callerSessionId !== undefined && session.parent !== request.callerSessionId)
    throw new NotCallersChildError(
      `session ${id} is not a child of the calling session; ask the user before repeating with --force`,
    )
  if (session.tmuxName !== null) await tmux.killSession(session.tmuxName)
  projection.dispatch({ type: 'session-unregistered', id })
  // Re-read: the dying agent may have raised an alert while the tmux kill was in flight.
  if (projection.sessions().some((row) => row.id === id && row.alert !== null)) {
    projection.updateOverlay((base) => withoutAlert(base, id))
    projection.dispatch({ type: 'alert-changed', sessionId: id, alert: null })
  }
}

function messageHeader(
  sessions: readonly SessionState[],
  source: SendSessionMessageRequest['source'],
): string {
  if (source?.type === 'pr-watch') return '[PR watch notification]'
  const sender =
    source?.type === 'session'
      ? sessions.find((session) => session.id === source.callerSessionId)
      : undefined
  if (sender === undefined) return '[Message from external shell]'
  const name = sender.sessionName ? `/${sender.sessionName}` : ''
  return `[Message from session ${sender.id}${name}]`
}

export async function sendSessionMessage(
  deps: SessionsDeps,
  target: string,
  request: SendSessionMessageRequest,
): Promise<void> {
  const sessions = deps.projection.sessions()
  const { id } = resolveSessionTarget(sessions, target)
  if (deps.harness.sendMessage === undefined)
    throw new SessionMessagingError('garden send is not supported by the selected harness')
  const message = `${messageHeader(sessions, request.source)}\n\n${request.message}`
  await deps.harness.sendMessage(id, message, async () => {
    const current = findSession(deps.projection, id)
    const panes = await deps.tmux.listPanes()
    if (
      current.tmuxName === null ||
      !panes.some((pane) => pane.session === current.tmuxName && !pane.dead)
    )
      throw new SessionMessagingError(
        'Resume this pending session before sending its first message',
      )
    if (deps.tmux.submitMessage === undefined)
      throw new SessionMessagingError('Pending session delivery is unavailable')
    await deps.tmux.submitMessage(current.tmuxName, message)
  })
}
