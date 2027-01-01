import type {
  AlertResponse,
  ClaimReviewResponse,
  CreateSessionResponse,
  DigestResponse,
  OkResponse,
  Placement,
  ResolveSessionResponse,
  ResumeSessionResponse,
  ReviewItem,
  ReviewQueue,
  SendSessionMessageRequest,
  SessionsFilter,
  SessionsResponse,
  SpawnOptions,
  StartReviewSessionResponse,
  WatchesResponse,
  WatchResponse,
  WatchSummary,
} from '@garden/shared'
import { resolve } from 'node:path'
import * as http from './http.js'
import { CliHttpError } from './http.js'
import { writeAll, type WritableLike } from './io.js'

export interface Io {
  readonly stdout: WritableLike
  readonly stderr: WritableLike
}

/** The `garden` bin's own message for the verb that needs a caller session and finds
 *  none — `adopt` reads `GARDEN_SESSION_ID` as "self" and fails this way when it's unset. */
const NO_CALLER_SESSION = 'GARDEN_SESSION_ID is not set'

/** The calls a subcommand needs. `./http.ts`'s exports satisfy this by shape. */
export interface CliClient {
  listSessions(filter?: SessionsFilter): Promise<SessionsResponse>
  createSession(
    cwd: string,
    callerSessionId?: string,
    options?: SpawnOptions,
  ): Promise<CreateSessionResponse>
  resolveSession(target: string): Promise<ResolveSessionResponse>
  resumeSession(id: string, options?: SpawnOptions): Promise<ResumeSessionResponse>
  killSession(id: string, callerSessionId?: string): Promise<OkResponse>
  sendSessionMessage(
    id: string,
    request: SendSessionMessageRequest,
    signal?: AbortSignal,
  ): Promise<OkResponse>
  placeSession(id: string, placement: Placement): Promise<OkResponse>
  watch(
    sessionId: string,
    request: {
      pr: number
      repo?: string
      kinds?: readonly string[]
      ignoreChecks?: readonly string[]
      unignoreChecks?: readonly string[]
    },
  ): Promise<WatchResponse>
  unwatch(sessionId: string, target: { pr: number; repo?: string }): Promise<OkResponse>
  watches(sessionId: string): Promise<WatchesResponse>
  raiseAlert(sessionId: string, text: string): Promise<AlertResponse>
  clearAlert(sessionId: string): Promise<OkResponse>
  digest(id: string): Promise<DigestResponse>
  reviews(): Promise<ReviewQueue>
  startReview(owner: string, name: string, number: number): Promise<StartReviewSessionResponse>
  claimReview(
    owner: string,
    name: string,
    number: number,
    sessionId: string,
  ): Promise<ClaimReviewResponse>
  dismissReview(owner: string, name: string, number: number): Promise<void>
}

export const defaultClient: CliClient = http

export function runSend(
  io: Io,
  id: string,
  request: SendSessionMessageRequest,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.sendSessionMessage(id, request),
    () => 'sent',
  )
}

function printResult(io: Io, json: boolean, data: unknown, line: () => string): Promise<void> {
  return writeAll(io.stdout, json ? `${JSON.stringify(data)}\n` : `${line()}\n`)
}

function printError(io: Io, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  return writeAll(io.stderr, `garden: ${message}\n`)
}

async function runCommand<T>(
  io: Io,
  json: boolean,
  action: () => Promise<T>,
  line: (result: T) => string,
): Promise<0 | 1> {
  try {
    const result = await action()
    await printResult(io, json, result, () => line(result))
    return 0
  } catch (error) {
    await printError(io, error)
    return 1
  }
}

export async function runNew(
  io: Io,
  dir: string,
  json: boolean,
  client: CliClient = defaultClient,
  options: SpawnOptions = {},
  callerSessionId?: string,
): Promise<0 | 1> {
  // The server's cwd is not the caller's, so a relative dir must be resolved here.
  const absoluteDir = resolve(dir)
  let created: CreateSessionResponse | undefined
  const exitCode = await runCommand(
    io,
    json,
    async () => (created = await client.createSession(absoluteDir, callerSessionId, options)),
    ({ id, tmuxName, sessionName }) =>
      [id, tmuxName, ...(sessionName === undefined ? [] : [sessionName])].join('\t'),
  )
  if (created !== undefined) await warnIfNoParent(io, created, callerSessionId)
  return exitCode
}

/** A spawn with no parent still succeeds, so this is the only sign the caller gets. */
async function warnIfNoParent(
  io: Io,
  { id, unknownCaller }: CreateSessionResponse,
  callerSessionId: string | undefined,
): Promise<void> {
  if (callerSessionId !== undefined && unknownCaller !== true) return
  const reason =
    callerSessionId === undefined
      ? `${NO_CALLER_SESSION}, so session ${id} has no parent and \`garden adopt\` will fail from here too`
      : `this garden instance does not know the calling session, so session ${id} has no parent`
  await writeAll(io.stderr, `garden: warning: ${reason}; group it in the web console\n`)
}

export function runLs(
  io: Io,
  json: boolean,
  client: CliClient = defaultClient,
  filter?: SessionsFilter,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    async () => (await client.listSessions(filter)).sessions,
    (sessions) =>
      sessions.length === 0
        ? 'no sessions'
        : sessions
            .map((s) =>
              [
                s.id,
                s.tmuxName ?? '-',
                s.liveness,
                s.status ?? '-',
                s.title ?? s.cwd,
                ...(s.sessionName ? [s.sessionName] : []),
              ].join('\t'),
            )
            .join('\n'),
  )
}

/** `garden resolve`'s exit codes. 1 stays what it is for every command: the request failed. */
export const RESOLVE_EXIT = { notFound: 2, ambiguous: 3, unreachable: 4 } as const

/** Prints only what the caller passes on: the name for `SendMessage`, or the command to use. */
export async function runResolve(
  io: Io,
  target: string,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<number> {
  let resolved: ResolveSessionResponse
  try {
    resolved = await client.resolveSession(target)
  } catch (error) {
    await printError(io, error)
    const status = error instanceof CliHttpError ? error.status : undefined
    if (status === 404) return RESOLVE_EXIT.notFound
    return status === 409 ? RESOLVE_EXIT.ambiguous : 1
  }
  const { id, tmuxName, delivery } = resolved
  const handle = tmuxName ?? id
  if (json) await writeAll(io.stdout, `${JSON.stringify(resolved)}\n`)
  if (delivery.type === 'unreachable') {
    await printError(io, new Error(`cannot message ${handle}: ${delivery.reason}`))
    return RESOLVE_EXIT.unreachable
  }
  if (!json)
    await writeAll(
      io.stdout,
      delivery.type === 'send-message'
        ? `${delivery.name}\n`
        : `use: garden send ${handle} '<message>'\n`,
    )
  return 0
}

export async function runResume(
  io: Io,
  id: string,
  json: boolean,
  client: CliClient = defaultClient,
  options: SpawnOptions = {},
): Promise<0 | 1> {
  let resumed: ResumeSessionResponse | undefined
  const exitCode = await runCommand(
    io,
    json,
    async () => (resumed = await client.resumeSession(id, options)),
    (result) => `${result.id}\t${result.tmuxName}`,
  )
  if (resumed?.cwdFallback !== undefined) {
    const { missing, used } = resumed.cwdFallback
    await writeAll(
      io.stderr,
      `garden: warning: ${missing} no longer exists; resumed in the main checkout, ${used}\n`,
    )
  }
  return exitCode
}

export function runKill(
  io: Io,
  id: string,
  json: boolean,
  client: CliClient = defaultClient,
  callerSessionId?: string,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.killSession(id, callerSessionId),
    () => 'killed',
  )
}

export function runAdopt(
  io: Io,
  target: string,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => {
      const self = process.env.GARDEN_SESSION_ID
      if (self === undefined) throw new Error(NO_CALLER_SESSION)
      return client.placeSession(target, { type: 'parent', parentId: self })
    },
    () => 'adopted',
  )
}

/** What the watch verbs read from the environment and flags: the session is the explicit
 *  `--session`, else the caller's own `GARDEN_SESSION_ID`. */
function watchSession(env: NodeJS.ProcessEnv, explicit: string | undefined): string {
  const session = explicit ?? env.GARDEN_SESSION_ID
  if (session === undefined || session === '') throw new Error(NO_CALLER_SESSION)
  return session
}

function watchLine(watch: WatchSummary): string {
  const ignoring =
    watch.ignoredChecks.length === 0 ? '' : ` ignoring: ${watch.ignoredChecks.join(', ')}`
  return `${watch.repo}#${String(watch.pr)} ${watch.kinds.join(',')} ${watch.status}${
    watch.pendingDigest ? ' pending' : ''
  }${ignoring}`
}

export interface WatchTarget {
  readonly env: NodeJS.ProcessEnv
  readonly session: string | undefined
  readonly pr: number
  readonly repo: string | undefined
}

export function runWatch(
  io: Io,
  target: WatchTarget & {
    readonly kinds: readonly string[] | undefined
    readonly ignoreChecks?: readonly string[] | undefined
    readonly unignoreChecks?: readonly string[] | undefined
  },
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () =>
      client.watch(watchSession(target.env, target.session), {
        pr: target.pr,
        ...(target.repo === undefined ? {} : { repo: target.repo }),
        ...(target.kinds === undefined ? {} : { kinds: target.kinds }),
        ...(target.ignoreChecks === undefined ? {} : { ignoreChecks: target.ignoreChecks }),
        ...(target.unignoreChecks === undefined ? {} : { unignoreChecks: target.unignoreChecks }),
      }),
    (result) => watchLine(result.watch),
  )
}

export function runUnwatch(
  io: Io,
  target: Omit<WatchTarget, 'pr'> & { readonly pr: number | 'all' },
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    async (): Promise<OkResponse> => {
      const session = watchSession(target.env, target.session)
      if (target.pr !== 'all') {
        return client.unwatch(session, {
          pr: target.pr,
          ...(target.repo === undefined ? {} : { repo: target.repo }),
        })
      }
      for (const { pr, repo } of (await client.watches(session)).watches) {
        try {
          await client.unwatch(session, { pr, repo })
        } catch (error) {
          // A watch removed since the list was read has nothing left to remove.
          if (!(error instanceof CliHttpError && error.status === 404)) throw error
        }
      }
      return { ok: true }
    },
    () => 'unwatched',
  )
}

export function runWatches(
  io: Io,
  target: Pick<WatchTarget, 'env' | 'session'>,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.watches(watchSession(target.env, target.session)),
    ({ watches }) => (watches.length === 0 ? 'no watches' : watches.map(watchLine).join('\n')),
  )
}

/** An alert is always the caller's own: there is no flag to raise one on another session. */
function callerSession(env: NodeJS.ProcessEnv): string {
  const session = env.GARDEN_SESSION_ID
  if (session === undefined || session === '') throw new Error(NO_CALLER_SESSION)
  return session
}

export function runAlert(
  io: Io,
  target: { readonly env: NodeJS.ProcessEnv; readonly text: string },
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.raiseAlert(callerSession(target.env), target.text),
    () => 'alert raised',
  )
}

export function runAlertClear(
  io: Io,
  target: { readonly env: NodeJS.ProcessEnv },
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.clearAlert(callerSession(target.env)),
    () => 'alert cleared',
  )
}

/** A digest is global: it needs no session, so a worker with another `GARDEN_SESSION_ID` can
 *  read what a delivered line counted. */
export function runDigest(
  io: Io,
  id: string,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    async () => {
      try {
        return await client.digest(id)
      } catch (error) {
        if (error instanceof CliHttpError && error.status === 404)
          throw new Error(`no digest ${id} (expired or never recorded)`, { cause: error })
        throw error
      }
    },
    ({ digest }) => digest.line,
  )
}

/** A review request named on the command line as `owner/name#N`. */
export interface ReviewRef {
  readonly owner: string
  readonly name: string
  readonly number: number
}

const refKey = ({ owner, name, number }: ReviewRef) => `${owner}/${name}#${String(number)}`

function reviewLine(item: ReviewItem): string {
  return [
    item.key,
    item.draft ? 'draft' : 'ready',
    item.author,
    item.updatedAt,
    item.sessionId ?? '-',
    item.title,
  ].join('\t')
}

/** A queue fault is data, not an error: the items shown are the last good poll's. */
function queueLines(queue: ReviewQueue): string {
  const lines = queue.items.map(reviewLine)
  if (queue.fault !== null)
    lines.push(`fault: ${queue.fault} (polled ${queue.polledAt ?? 'never'})`)
  return lines.length === 0 ? 'no review requests' : lines.join('\n')
}

export function runReviewsList(
  io: Io,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(io, json, () => client.reviews(), queueLines)
}

export function runReviewsStart(
  io: Io,
  ref: ReviewRef,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    () => client.startReview(ref.owner, ref.name, ref.number),
    (result) => result.sessionId,
  )
}

export function runReviewsClaim(
  io: Io,
  target: { readonly env: NodeJS.ProcessEnv; readonly session: string | undefined; ref: ReviewRef },
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  const { ref } = target
  return runCommand(
    io,
    json,
    () =>
      client.claimReview(ref.owner, ref.name, ref.number, watchSession(target.env, target.session)),
    (result) =>
      `linked ${refKey(ref)} to ${result.sessionId}` +
      (result.previousSessionId === null ? '' : ` (moved from ${result.previousSessionId})`),
  )
}

export function runReviewsDismiss(
  io: Io,
  ref: ReviewRef,
  json: boolean,
  client: CliClient = defaultClient,
): Promise<0 | 1> {
  return runCommand(
    io,
    json,
    async (): Promise<OkResponse> => {
      await client.dismissReview(ref.owner, ref.name, ref.number)
      return { ok: true }
    },
    () => 'dismissed',
  )
}
