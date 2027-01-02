import type { ClaimReviewResponse } from '@garden/shared'
import { normalizeRepo } from '../domain/watches.js'
import { NoLocalCloneError, ReviewNotFoundError } from './errors.js'
import type { ConfigPort } from './ports.js'
import type { ReviewStore } from './reviews.js'
import { resolveSessionTarget } from './sessionTargets.js'
import { createSession } from './sessions.js'
import type { SessionsDeps } from './sessions.js'

export interface ReviewSessions {
  /** The session for a review request: the linked one if there is one, even when it has since
   *  been killed, else a new one in the request's clone, linked before it is returned. A link to
   *  a session missing from the projection counts as no link and is replaced. A new session
   *  starts with the configured `reviewPrompt`, `{number}` filled in; a linked one is sent
   *  nothing. */
  start(owner: string, name: string, number: number): Promise<{ sessionId: string }>
  /** Links the review request to an existing session, moving the link off any other session.
   *  Claiming into the session that already holds the link writes nothing. A link to a missing
   *  session is no link, so `previousSessionId` is null for it. */
  claim(owner: string, name: string, number: number, target: string): Promise<ClaimReviewResponse>
}

export function createReviewSessions(
  deps: SessionsDeps & {
    readonly reviews: Pick<ReviewStore, 'item' | 'link'>
    readonly config: Pick<ConfigPort, 'read'>
  },
): ReviewSessions {
  /** Concurrent starts for one request share a creation, so a double click makes one session. */
  const starting = new Map<string, Promise<string>>()

  const queuedItem = (owner: string, name: string, number: number) => {
    const repo = normalizeRepo(`${owner}/${name}`)
    if (repo === null) throw new ReviewNotFoundError(`no review request for ${owner}/${name}`)
    const key = `${repo}#${String(number)}`
    const item = deps.reviews.item(key)
    if (item === undefined) throw new ReviewNotFoundError(`no review request ${key}`)
    return { key, repo, item }
  }

  return {
    async start(owner, name, number) {
      const { key, repo, item } = queuedItem(owner, name, number)
      if (item.sessionId !== null) return { sessionId: item.sessionId }
      const { clonePath } = item
      if (clonePath === null) throw new NoLocalCloneError(`no local clone of ${repo}`)

      const template = deps.config.read().reviewPrompt
      const prompt = template?.replaceAll('{number}', String(number))

      let creation = starting.get(key)
      if (creation === undefined) {
        creation = (async () => {
          try {
            const { id } = await createSession(deps, {
              cwd: clonePath,
              ...(prompt === undefined ? {} : { prompt }),
            })
            deps.reviews.link(key, id)
            return id
          } finally {
            starting.delete(key)
          }
        })()
        starting.set(key, creation)
      }
      return { sessionId: await creation }
    },

    async claim(owner, name, number, target) {
      const { key, item } = queuedItem(owner, name, number)
      const { id: sessionId } = await resolveSessionTarget(deps, target)
      if (item.sessionId === sessionId) return { sessionId, previousSessionId: null }
      deps.reviews.link(key, sessionId)
      return { sessionId, previousSessionId: item.sessionId }
    },
  }
}
