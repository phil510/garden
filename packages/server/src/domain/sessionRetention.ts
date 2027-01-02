import type { GardenState } from './types.js'

function keepCwds<T>(cache: Record<string, T>, cwds: ReadonlySet<string>): Record<string, T> {
  const entries = Object.entries(cache)
  return entries.every(([cwd]) => cwds.has(cwd))
    ? cache
    : Object.fromEntries(entries.filter(([cwd]) => cwds.has(cwd)))
}

export function expireSessions(
  state: GardenState,
  cutoff: number,
  protectedIds: ReadonlySet<string>,
): GardenState {
  const expired: string[] = []
  const cwds = new Set<string>()
  for (const session of Object.values(state.sessions)) {
    const pane = session.tmuxName === null ? undefined : state.tmux[session.tmuxName]
    if (
      session.lastActivity >= cutoff ||
      pane?.paneDead === false ||
      protectedIds.has(session.id) ||
      session.alert !== null ||
      session.watches.length > 0 ||
      session.pipeConnected
    ) {
      cwds.add(session.cwd)
    } else {
      expired.push(session.id)
    }
  }

  const repoRoots = keepCwds(state.repoRoots, cwds)
  const branches = keepCwds(state.branches, cwds)
  if (expired.length === 0) {
    if (repoRoots === state.repoRoots && branches === state.branches) return state
    return { ...state, repoRoots, branches }
  }

  const sessions = { ...state.sessions }
  const transcriptTitles = { ...state.transcriptTitles }
  const ended = { ...state.ended }
  const reported = { ...state.reported }
  for (const id of expired) {
    delete sessions[id]
    delete transcriptTitles[id]
    delete ended[id]
    delete reported[id]
  }
  return { ...state, sessions, transcriptTitles, ended, reported, repoRoots, branches }
}
