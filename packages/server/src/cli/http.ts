import { homedir } from 'node:os'
import type {
  AlertResponse,
  ClaimReviewRequest,
  ClaimReviewResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  DigestResponse,
  DismissReviewFailure,
  ErrorResponse,
  KillSessionRequest,
  OkResponse,
  Placement,
  PlacementRequest,
  RaiseAlertRequest,
  ResolveSessionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SendSessionMessageRequest,
  ReviewQueue,
  SessionsFilter,
  SessionsResponse,
  SpawnOptions,
  StartReviewSessionResponse,
  WatchesResponse,
  WatchResponse,
} from '@garden/shared'
import { pipeStreamPath } from '@garden/shared'
import { ensureConfigFile, loadConfig } from '../config.js'

/** The server did not answer, or answered with an error the client can only surface. */
export class CliHttpError extends Error {
  /** The HTTP status of an error response; undefined when the server never answered. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = 'CliHttpError'
    this.status = options?.status
  }
}

function hostPort(): string {
  const home = homedir()
  const config = loadConfig(process.env, ensureConfigFile(home), home)
  return `${config.host}:${String(config.port)}`
}

function baseUrl(): string {
  return `http://${hostPort()}`
}

/** The session's pipe stream URL. Read afresh on every call so a restarted server, which may
 *  have moved, is found again. */
export function pipeUrl(sessionId: string): string {
  return `ws://${hostPort()}${pipeStreamPath(sessionId)}`
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function sessionActionPath(
  target: string,
  action: string,
  params: Readonly<Record<string, string>> = {},
): string {
  if (uuidPattern.test(target)) {
    const query = new URLSearchParams(params).toString()
    return `/sessions/${encodeURIComponent(target)}/${action}${query === '' ? '' : `?${query}`}`
  }
  // Query values avoid the router's path parameter limit and URL dot-segment normalization.
  const query = new URLSearchParams({ target, ...params })
  return `/sessions/-/${action}?${query.toString()}`
}

/** Resolves the current conversation on the server, keeping native harness ids private. */
export function sendSessionMessage(
  sessionId: string,
  body: SendSessionMessageRequest,
  signal?: AbortSignal,
): Promise<OkResponse> {
  return request(sessionActionPath(sessionId, 'messages'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  })
}

/** `describeError` words an error body that carries no `error` field. */
async function request<T>(
  path: string,
  init?: RequestInit,
  describeError?: (body: unknown) => string,
): Promise<T> {
  const url = `${baseUrl()}${path}`
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (cause) {
    const failure = cause instanceof Error && cause.cause !== undefined ? cause.cause : cause
    const code = (failure as { code?: unknown } | null)?.code
    if (code === 'ECONNREFUSED') {
      throw new CliHttpError(`garden server is not running at ${url}`, {
        cause,
      })
    }
    const detail = failure instanceof Error ? failure.message : String(failure)
    const reason = typeof code === 'string' ? `${code}: ${detail}` : detail
    const advice =
      code === 'EPERM' || code === 'EACCES' ? " — check this command's network permissions" : ''
    throw new CliHttpError(`cannot reach garden server at ${url}: ${reason}${advice}`, { cause })
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ErrorResponse | null
    const message =
      body?.error ??
      (body === null ? undefined : describeError?.(body)) ??
      `garden server returned ${String(response.status)}`
    throw new CliHttpError(message, { status: response.status })
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

/** Mirrors `packages/web/src/api/client.ts`'s `URLSearchParams` idiom for building a query. */
function sessionsQuery(filter: SessionsFilter): string {
  const params = new URLSearchParams()
  if (filter.sinceDays !== undefined) params.set('sinceDays', String(filter.sinceDays))
  if (filter.maxRecapChars !== undefined) params.set('maxRecapChars', String(filter.maxRecapChars))
  if (filter.live !== undefined) params.set('live', String(filter.live))
  if (filter.status !== undefined) params.set('status', filter.status)
  if (filter.swarmId !== undefined) params.set('swarm', filter.swarmId)
  const query = params.toString()
  return query === '' ? '' : `?${query}`
}

export function listSessions(filter?: SessionsFilter): Promise<SessionsResponse> {
  return request(`/sessions${filter === undefined ? '' : sessionsQuery(filter)}`)
}

export function resolveSession(target: string): Promise<ResolveSessionResponse> {
  return request(sessionActionPath(target, 'resolve'))
}

function definedSpawnOptions({ model, effort }: SpawnOptions): SpawnOptions {
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  }
}

export function createSession(
  cwd: string,
  callerSessionId?: string,
  options: SpawnOptions = {},
): Promise<CreateSessionResponse> {
  const body: CreateSessionRequest = {
    cwd,
    ...(callerSessionId === undefined ? {} : { callerSessionId }),
    ...definedSpawnOptions(options),
  }
  return request('/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function resumeSession(
  id: string,
  options: SpawnOptions = {},
): Promise<ResumeSessionResponse> {
  const body: ResumeSessionRequest = definedSpawnOptions(options)
  return request(sessionActionPath(id, 'resume'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function killSession(id: string, callerSessionId?: string): Promise<OkResponse> {
  const path = sessionActionPath(id, 'kill')
  if (callerSessionId === undefined) return request(path, { method: 'POST' })
  const body: KillSessionRequest = { callerSessionId }
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function placeSession(id: string, placement: Placement): Promise<OkResponse> {
  const body: PlacementRequest = { placement }
  return request(sessionActionPath(id, 'placement'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** `kinds` and the check names are passed through as typed by the user; the server validates them. */
export function watch(
  sessionId: string,
  body: {
    pr: number
    repo?: string
    kinds?: readonly string[]
    ignoreChecks?: readonly string[]
    unignoreChecks?: readonly string[]
  },
): Promise<WatchResponse> {
  return request(sessionActionPath(sessionId, 'watches'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function unwatch(
  sessionId: string,
  target: { pr: number; repo?: string },
): Promise<OkResponse> {
  const params = {
    pr: String(target.pr),
    ...(target.repo === undefined ? {} : { repo: target.repo }),
  }
  return request(sessionActionPath(sessionId, 'watches', params), { method: 'DELETE' })
}

export function watches(sessionId: string): Promise<WatchesResponse> {
  return request(sessionActionPath(sessionId, 'watches'))
}

export function raiseAlert(sessionId: string, text: string): Promise<AlertResponse> {
  const body: RaiseAlertRequest = { text }
  return request(`/sessions/${encodeURIComponent(sessionId)}/alert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function clearAlert(sessionId: string): Promise<OkResponse> {
  return request(`/sessions/${encodeURIComponent(sessionId)}/alert`, { method: 'DELETE' })
}

export function digest(id: string): Promise<DigestResponse> {
  return request(`/digests/${encodeURIComponent(id)}`)
}

export function reviews(): Promise<ReviewQueue> {
  return request('/reviews')
}

function reviewPath(owner: string, name: string, number: number, action: string): string {
  return `/reviews/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${String(number)}/${action}`
}

export function startReview(
  owner: string,
  name: string,
  number: number,
): Promise<StartReviewSessionResponse> {
  return request(reviewPath(owner, name, number, 'session'), { method: 'POST' })
}

export function claimReview(
  owner: string,
  name: string,
  number: number,
  sessionId: string,
): Promise<ClaimReviewResponse> {
  const body: ClaimReviewRequest = { sessionId }
  return request(reviewPath(owner, name, number, 'claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Resolves once GitHub has dropped the request; a refusal rejects with its kind and status. */
export async function dismissReview(owner: string, name: string, number: number): Promise<void> {
  await request<void>(reviewPath(owner, name, number, 'dismiss'), { method: 'POST' }, (body) => {
    const { kind, status } = body as DismissReviewFailure
    return `GitHub refused the dismiss: ${kind}${status === undefined ? '' : ` (${String(status)})`}`
  })
}
