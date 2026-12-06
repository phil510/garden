import type { ErrorResponse, FileResponse, TreeResponse } from '@garden/shared'
import type { FastifyInstance } from 'fastify'
import { readAbsoluteFile, readFile, readTree } from '../../app/filesystem.js'
import type { FilesystemDeps, ScopeRequest } from '../../app/filesystem.js'

interface FsQuerystring {
  readonly session?: string
  readonly root?: string
  readonly path?: string
  readonly refresh?: string
}

/** Exactly one of `?session=` / `?root=`; anything else (neither, both, a repeated key) is
 *  not a scope. */
function scopeOf({ session, root }: FsQuerystring): ScopeRequest | undefined {
  if (typeof session === 'string' && root === undefined) return { sessionId: session }
  if (typeof root === 'string' && session === undefined) return { root }
  return undefined
}

const SCOPE_REQUIRED: ErrorResponse = {
  error: 'exactly one of the session or root query parameters is required',
}

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::[0-9]+)?$/i

export function fsRoutes(app: FastifyInstance, deps: FilesystemDeps) {
  app.get<{ Querystring: FsQuerystring }>('/fs/tree', async (request, reply) => {
    const scope = scopeOf(request.query)
    if (scope === undefined) return reply.code(400).send(SCOPE_REQUIRED)
    const { path = '' } = request.query
    if (typeof path !== 'string')
      return reply
        .code(400)
        .send({ error: 'path query parameter must be a single value' } satisfies ErrorResponse)
    const { refresh } = request.query
    if (refresh !== undefined && typeof refresh !== 'string')
      return reply
        .code(400)
        .send({ error: 'refresh query parameter must be a single value' } satisfies ErrorResponse)
    const result: TreeResponse = await readTree(deps, {
      ...scope,
      path,
      ...(refresh === undefined ? {} : { refresh }),
    })
    return reply.send(result)
  })

  app.get<{ Querystring: FsQuerystring }>('/fs/file', async (request, reply) => {
    const scope = scopeOf(request.query)
    if (scope === undefined) return reply.code(400).send(SCOPE_REQUIRED)
    const { path } = request.query
    if (typeof path !== 'string')
      return reply
        .code(400)
        .send({ error: 'path query parameter is required' } satisfies ErrorResponse)
    const result: FileResponse = await readFile(deps, { ...scope, path })
    return reply.send(result)
  })

  app.get<{ Querystring: Pick<FsQuerystring, 'path'> }>(
    '/fs/absolute-file',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      reply.header('Cross-Origin-Resource-Policy', 'same-origin')
      // Use the raw Host so a hostname that resolves to loopback cannot read local files.
      if (!LOOPBACK_HOST.test(request.headers.host ?? '')) {
        return reply
          .code(403)
          .send({ error: 'a loopback host is required' } satisfies ErrorResponse)
      }
      const { path } = request.query
      if (typeof path !== 'string')
        return reply
          .code(400)
          .send({ error: 'path query parameter is required' } satisfies ErrorResponse)
      return reply.send(await readAbsoluteFile(path))
    },
  )
}
