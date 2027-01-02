import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ErrorResponse,
  KillSessionRequest,
  OkResponse,
  ResumeSessionRequest,
  ResolveSessionResponse,
  ResumeSessionResponse,
  SessionsFilter,
  SessionsResponse,
  SendSessionMessageRequest,
} from '@garden/shared'
import { isEffortLevel, isModelName, isStatus, parseNonNegativeInt } from '@garden/shared'
import type { FastifyInstance } from 'fastify'
import {
  createSession,
  killSession,
  resumeSession,
  sendSessionMessage,
} from '../../app/sessions.js'
import type { ResumeSessionDeps } from '../../app/sessions.js'
import { resolveSession } from '../../app/sessionTargets.js'
import { sessionTarget, type SessionTargetRoute } from '../sessionTarget.js'

function isCreateSessionRequest(body: unknown): body is CreateSessionRequest {
  if (typeof body !== 'object' || body === null) return false
  const record = body as Record<string, unknown>
  if (typeof record.cwd !== 'string') return false
  if (record.callerSessionId !== undefined && typeof record.callerSessionId !== 'string')
    return false
  return hasValidSpawnOptions(record)
}

function hasValidSpawnOptions(record: Record<string, unknown>): boolean {
  const { model, effort } = record
  if (model !== undefined && (typeof model !== 'string' || !isModelName(model))) return false
  return effort === undefined || (typeof effort === 'string' && isEffortLevel(effort))
}

/** A missing body is valid: the web client resumes without one. */
function isResumeSessionRequest(body: unknown): body is ResumeSessionRequest | undefined {
  if (body === undefined || body === null) return true
  if (typeof body !== 'object' || Array.isArray(body)) return false
  return hasValidSpawnOptions(body as Record<string, unknown>)
}

/** A missing body is valid: the web client kills without one. */
function isKillSessionRequest(body: unknown): body is KillSessionRequest | undefined {
  if (body === undefined || body === null) return true
  if (typeof body !== 'object' || Array.isArray(body)) return false
  const { callerSessionId } = body as Record<string, unknown>
  return callerSessionId === undefined || typeof callerSessionId === 'string'
}

function isSessionMessageBody(body: unknown): body is { message: string; source?: unknown } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false
  const message = (body as Record<string, unknown>)['message']
  if (typeof message !== 'string' || message.trim() === '') return false
  for (let index = 0; index < message.length; index += 1) {
    const code = message.charCodeAt(index)
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) return false
  }
  return true
}

function isMessageSource(source: unknown): source is SendSessionMessageRequest['source'] {
  if (source === undefined) return true
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return false
  const { type, callerSessionId } = source as Record<string, unknown>
  return type === 'pr-watch' || (type === 'session' && typeof callerSessionId === 'string')
}

interface SessionsQuerystring {
  sinceDays?: string | string[]
  maxRecapChars?: string | string[]
  live?: string | string[]
  status?: string | string[]
  swarm?: string | string[]
}

type ParsedFilter = { ok: true; filter: SessionsFilter } | { ok: false; error: string }

type NarrowedField = { ok: true; value: string | undefined } | { ok: false; error: string }

/** Fastify's querystring parser turns a repeated key into an array, even though a
 *  well-formed request only ever supplies one value per field — this is the one place
 *  that distinction is enforced, before any field-specific parsing runs. A length-1 array
 *  can't occur with the pinned `fast-querystring` parser (a repeated key is always
 *  length >= 2), so every array is rejected unconditionally rather than special-cased. */
function narrowQueryField(field: string, raw: string | string[] | undefined): NarrowedField {
  if (Array.isArray(raw)) return { ok: false, error: `${field} must not be repeated` }
  return { ok: true, value: raw }
}

/** Validates and translates the querystring into a `SessionsFilter`, rejecting a repeated
 *  key (see `narrowQueryField`), a non-numeric or negative `sinceDays`/`maxRecapChars`, and
 *  an unmatchable `status` with a 400 rather than passing it through. The 7-day/500-char
 *  defaults belong to `sessionsFilter.ts`, not here — an omitted field is simply left off
 *  the returned filter. */
function parseSessionsFilter(query: SessionsQuerystring): ParsedFilter {
  const filter: SessionsFilter = {}

  const sinceDaysField = narrowQueryField('sinceDays', query.sinceDays)
  if (!sinceDaysField.ok) return sinceDaysField
  if (sinceDaysField.value !== undefined) {
    const sinceDays = parseNonNegativeInt(sinceDaysField.value)
    if (sinceDays === undefined)
      return { ok: false, error: 'sinceDays must be a non-negative integer' }
    filter.sinceDays = sinceDays
  }

  const maxRecapCharsField = narrowQueryField('maxRecapChars', query.maxRecapChars)
  if (!maxRecapCharsField.ok) return maxRecapCharsField
  if (maxRecapCharsField.value !== undefined) {
    const maxRecapChars = parseNonNegativeInt(maxRecapCharsField.value)
    if (maxRecapChars === undefined)
      return { ok: false, error: 'maxRecapChars must be a non-negative integer' }
    filter.maxRecapChars = maxRecapChars
  }

  const liveField = narrowQueryField('live', query.live)
  if (!liveField.ok) return liveField
  if (liveField.value !== undefined) {
    if (liveField.value !== 'true' && liveField.value !== 'false')
      return { ok: false, error: 'live must be "true" or "false"' }
    filter.live = liveField.value === 'true'
  }

  const statusField = narrowQueryField('status', query.status)
  if (!statusField.ok) return statusField
  if (statusField.value !== undefined) {
    if (!isStatus(statusField.value))
      return { ok: false, error: `invalid status: ${statusField.value}` }
    filter.status = statusField.value
  }

  const swarmField = narrowQueryField('swarm', query.swarm)
  if (!swarmField.ok) return swarmField
  if (swarmField.value !== undefined) filter.swarmId = swarmField.value

  return { ok: true, filter }
}

export function sessionRoutes(app: FastifyInstance, deps: ResumeSessionDeps) {
  app.get<{ Querystring: SessionsQuerystring }>('/sessions', (request, reply) => {
    const parsed = parseSessionsFilter(request.query)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error } satisfies ErrorResponse)
    return reply.send({
      sessions: deps.projection.sessions(parsed.filter),
    } satisfies SessionsResponse)
  })

  app.post('/sessions', async (request, reply) => {
    if (!isCreateSessionRequest(request.body))
      return reply
        .code(400)
        .send({ error: 'invalid create-session request' } satisfies ErrorResponse)
    const result = await createSession(deps, request.body)
    if (result.unknownCaller === true)
      request.log.warn(`unknown caller session, spawned without placement: ${result.id}`)
    return reply.send({
      id: result.id,
      tmuxName: result.tmuxName,
      ...(result.sessionName === undefined ? {} : { sessionName: result.sessionName }),
      ...(result.unknownCaller === true ? { unknownCaller: true } : {}),
    } satisfies CreateSessionResponse)
  })

  app.get<SessionTargetRoute>('/sessions/:id/resolve', async (request, reply) => {
    const result: ResolveSessionResponse = await resolveSession(deps, sessionTarget(request))
    return reply.send(result)
  })

  app.post<SessionTargetRoute>('/sessions/:id/resume', async (request, reply) => {
    const body: unknown = request.body
    if (!isResumeSessionRequest(body))
      return reply
        .code(400)
        .send({ error: 'invalid resume-session request' } satisfies ErrorResponse)
    const result: ResumeSessionResponse = await resumeSession(deps, {
      ...body,
      id: sessionTarget(request),
    })
    return reply.send(result)
  })

  app.post<SessionTargetRoute>('/sessions/:id/messages', async (request, reply) => {
    const body: unknown = request.body
    if (!isSessionMessageBody(body))
      return reply.code(400).send({
        error: 'message must be nonempty text without terminal control characters',
      } satisfies ErrorResponse)
    if (!isMessageSource(body.source))
      return reply.code(400).send({ error: 'invalid message source' } satisfies ErrorResponse)
    const delivery = new AbortController()
    const disconnect = () => delivery.abort()
    reply.raw.once('close', disconnect)
    try {
      await sendSessionMessage(
        deps,
        sessionTarget(request),
        {
          message: body.message,
          ...(body.source === undefined ? {} : { source: body.source }),
        },
        delivery.signal,
      )
      if (delivery.signal.aborted) return reply.hijack()
      return reply.send({ ok: true } satisfies OkResponse)
    } finally {
      reply.raw.off('close', disconnect)
    }
  })

  app.post<SessionTargetRoute>('/sessions/:id/kill', async (request, reply) => {
    const body: unknown = request.body
    if (!isKillSessionRequest(body))
      return reply.code(400).send({ error: 'invalid kill-session request' } satisfies ErrorResponse)
    await killSession(deps, { ...body, id: sessionTarget(request) })
    return reply.send({ ok: true } satisfies OkResponse)
  })
}
