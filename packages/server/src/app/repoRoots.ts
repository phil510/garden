import type { GitPort } from './ports.js'
import type { Projection } from './projection.js'
import { nearestExistingDirectory } from './resumeDirectory.js'

export interface RepoRootsDeps {
  readonly git: Pick<GitPort, 'repoRoot'>
  readonly projection: Projection
}

/**
 * Supplies the one session fact the fold cannot derive on its own: a cwd's repo root has to
 * be asked of git, and `reduce` runs no I/O. So this watches the projection for cwds it has
 * not asked about yet, asks, and dispatches the answer back as a fact — the same shape as
 * every other adapter-sourced event, which is what keeps the fold pure.
 *
 * Watching state rather than hooking each way a cwd can arrive is deliberate: a cwd reaches
 * the projection from a registered session, a transcript slice and a hook payload alike, and
 * a boot replay dispatches dozens of them before any client connects. One sweep over the
 * sessions covers all of those, with no resolution site to forget.
 *
 * Each cwd is asked about once while a retained session uses it. A directory in no repo makes git fail, and that failure is
 * the answer rather than something to retry: no fact is dispatched, so the session keeps the
 * null root it started with and works without a sidebar group. A directory that is gone is asked
 * about from its nearest existing parent, so a session whose worktree was removed stays in its
 * repo's group.
 */
export function watchRepoRoots(deps: RepoRootsDeps): () => void {
  const asked = new Map<string, symbol>()

  async function rootOf(cwd: string): Promise<string> {
    try {
      return await deps.git.repoRoot(cwd)
    } catch (error) {
      const existing = await nearestExistingDirectory(cwd)
      if (existing === cwd) throw error
      return deps.git.repoRoot(existing)
    }
  }

  function resolve(cwd: string): void {
    if (cwd === '' || asked.has(cwd)) return
    const request = Symbol()
    asked.set(cwd, request)
    void rootOf(cwd)
      .then((repoRoot) => {
        if (asked.get(cwd) === request) {
          deps.projection.dispatch({ type: 'repo-root-resolved', cwd, repoRoot })
        }
      })
      .catch(() => undefined)
  }

  function sweep(): void {
    const cwds = new Set(deps.projection.sessions().map((session) => session.cwd))
    for (const cwd of asked.keys()) if (!cwds.has(cwd)) asked.delete(cwd)
    for (const cwd of cwds) resolve(cwd)
  }

  const unsubscribe = deps.projection.subscribe(sweep)
  sweep()
  return () => {
    unsubscribe()
    asked.clear()
  }
}
