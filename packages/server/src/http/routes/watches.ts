import { isWatchKind } from '@garden/shared'
import type {
  AddWatchRequest,
  ErrorResponse,
  OkResponse,
  WatchesResponse,
  WatchResponse,
} from '@garden/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { addWatch, listWatches, removeWatch } from '../../app/watches.js'
import type { WatchesDeps } from '../../app/watches.js'
import { resolveSessionTarget, type SessionTargetDeps } from '../../app/sessionTargets.js'
import { sessionTarget, type SessionTargetRoute } from '../sessionTarget.js'

const isPrNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0

const isCheckNames = (value: unknown): boolean =>
  Array.isArray(value) && value.every((name) => typeof name === 'string' && name !== '')

function isAddWatchRequest(body: unknown): body is AddWatchRequest {
  if (typeof body !== 'object' || body === null) return false
  const { pr, repo, kinds, ignoreChecks, unignoreChecks } = body as Record<string, unknown>
  return (
    isPrNumber(pr) &&
    (repo === undefined || typeof repo === 'string') &&
    (kinds === undefined || (Array.isArray(kinds) && kinds.every(isWatchKind))) &&
    (ignoreChecks === undefined || isCheckNames(ignoreChecks)) &&
    (unignoreChecks === undefined || isCheckNames(unignoreChecks))
  )
}

export function watchRoutes(app: FastifyInstance, deps: WatchesDeps & SessionTargetDeps) {
  const sessionId = async (request: FastifyRequest<SessionTargetRoute>) =>
    (await resolveSessionTarget(deps, sessionTarget(request))).id

  app.get<SessionTargetRoute>('/sessions/:id/watches', async (request, reply) => {
    const result: WatchesResponse = { watches: listWatches(deps, await sessionId(request)) }
    return reply.send(result)
  })

  app.post<SessionTargetRoute>('/sessions/:id/watches', async (request, reply) => {
    if (!isAddWatchRequest(request.body))
      return reply.code(400).send({ error: 'invalid add-watch request' } satisfies ErrorResponse)
    const { pr, repo, kinds, ignoreChecks, unignoreChecks } = request.body
    const watch = await addWatch(deps, {
      sessionId: await sessionId(request),
      pr,
      ...(repo === undefined ? {} : { repo }),
      ...(kinds === undefined ? {} : { kinds }),
      ...(ignoreChecks === undefined ? {} : { ignoreChecks }),
      ...(unignoreChecks === undefined ? {} : { unignoreChecks }),
    })
    return reply.send({ watch } satisfies WatchResponse)
  })

  app.delete<SessionTargetRoute & { Querystring: { pr?: string; repo?: string } }>(
    '/sessions/:id/watches',
    async (request, reply) => {
      const { pr: rawPr, repo } = request.query
      const pr = rawPr !== undefined && /^\d+$/.test(rawPr) ? Number(rawPr) : undefined
      if (!isPrNumber(pr))
        return reply
          .code(400)
          .send({ error: 'pr must be a positive integer' } satisfies ErrorResponse)
      removeWatch(deps, {
        sessionId: await sessionId(request),
        pr,
        ...(repo === undefined ? {} : { repo }),
      })
      return reply.send({ ok: true } satisfies OkResponse)
    },
  )
}
