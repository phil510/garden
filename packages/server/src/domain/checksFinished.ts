import type { ChecksOutcome } from '@garden/shared'
import type { CheckRunFact, StatusFact } from './github.js'

const MINUTE_MS = 60_000
const NO_CHECKS_MINUTES = 10
const STILL_PENDING_MINUTES = 30
/** How long a finished set is held after a round starts. A new head or a PR just marked ready
 *  shows only its fastest (or its old) results until the rest of its runs register. */
const REGISTRATION_GRACE_MS = 3 * MINUTE_MS

export type CheckResult = 'passed' | 'failed' | 'cancelled'

/** One check as it stands now. `key` changes when the check reaches a result again. */
export interface CurrentCheck {
  readonly name: string
  readonly result: CheckResult | 'pending'
  readonly key: string
}

const CHECK_FAILURES = new Set(['failure', 'timed_out', 'startup_failure', 'action_required'])
const CHECK_PASSES = new Set(['success', 'neutral', 'skipped'])

export const isFailedConclusion = (conclusion: string) => CHECK_FAILURES.has(conclusion)

/** A conclusion that is neither a failure nor a pass (cancelled, stale) ended without a verdict. */
const runResult = (run: CheckRunFact): CurrentCheck['result'] => {
  if (run.completedAt === null || run.conclusion === null) return 'pending'
  if (isFailedConclusion(run.conclusion)) return 'failed'
  return CHECK_PASSES.has(run.conclusion) ? 'passed' : 'cancelled'
}

const statusResult = (state: string): CurrentCheck['result'] =>
  state === 'success' ? 'passed' : state === 'pending' ? 'pending' : 'failed'

/** Every check on a commit. A cancelled run with a later run of the same name is left out: a
 *  concurrency group cancels the old run when it starts the new one. A failed run always counts,
 *  since two workflows can share a job name and hiding a real failure costs more than naming an
 *  old one. */
export function currentChecks(
  runs: readonly CheckRunFact[],
  statuses: readonly StatusFact[],
): CurrentCheck[] {
  const latest = new Map<string, number>()
  for (const run of runs) latest.set(run.name, Math.max(run.id, latest.get(run.name) ?? 0))
  const checks: CurrentCheck[] = []
  for (const run of runs) {
    const result = runResult(run)
    if (result === 'cancelled' && latest.get(run.name) !== run.id) continue
    checks.push({
      name: run.name,
      result,
      key: `${String(run.id)}:${String(run.conclusion)}@${String(run.completedAt)}`,
    })
  }
  for (const status of statuses)
    checks.push({
      name: status.context,
      result: statusResult(status.state),
      key: `${status.context}:${status.state}@${String(status.updatedAt)}`,
    })
  return checks
}

/** One wait for the checks on a head to finish. Persisted, so a restart neither repeats a report
 *  nor restarts a timeout. */
export interface CheckRound {
  /** Epoch ms the poller first saw this round; every delay counts from it. */
  readonly since: number
  /** What was last reported: `none`, `pending`, or the finished set's result keys. */
  readonly reported: string | null
}

interface Head {
  readonly headSha: string | null
  readonly draft: boolean
}

const names = (checks: readonly CurrentCheck[], result: CurrentCheck['result']) => [
  ...new Set(checks.filter((check) => check.result === result).map((check) => check.name)),
]

/** Moves the round on to what the poller sees now, with the outcome to report, if any. A round
 *  starts with a new head, with the PR leaving draft (which can start new runs on the same head),
 *  and when checks run again after a report. `started` says an earlier outcome no longer
 *  describes the PR. */
export function advanceCheckRound(
  previous: Head & { readonly round: CheckRound | null },
  current: Head,
  checks: readonly CurrentCheck[],
  now: number,
): { round: CheckRound; started: boolean; outcome: ChecksOutcome | null } {
  const pending = names(checks, 'pending')
  const runningAgain =
    pending.length > 0 &&
    previous.round !== null &&
    previous.round.reported !== null &&
    previous.round.reported !== 'pending'
  const started =
    previous.round === null ||
    previous.headSha !== current.headSha ||
    (previous.draft && !current.draft) ||
    runningAgain
  const round = started || previous.round === null ? { since: now, reported: null } : previous.round

  const state = checks.length === 0 ? 'none' : pending.length > 0 ? 'pending' : 'finished'
  const wait = {
    none: NO_CHECKS_MINUTES * MINUTE_MS,
    pending: STILL_PENDING_MINUTES * MINUTE_MS,
    finished: REGISTRATION_GRACE_MS,
  }[state]
  const reporting =
    state === 'finished'
      ? checks
          .map((check) => check.key)
          .sort()
          .join('\n')
      : state
  if (now - round.since < wait || round.reported === reporting)
    return { round, started, outcome: null }
  return {
    round: { ...round, reported: reporting },
    started,
    outcome: {
      state,
      failed: names(checks, 'failed'),
      cancelled: names(checks, 'cancelled'),
      pending,
      headSha: current.headSha,
    },
  }
}

/** The outcome as a digest line says it. */
export function formatChecksOutcome(outcome: ChecksOutcome): string {
  if (outcome.state === 'none') return `no checks after ${String(NO_CHECKS_MINUTES)} minutes`
  if (outcome.state === 'pending')
    return `checks still pending after ${String(STILL_PENDING_MINUTES)} minutes: ${outcome.pending.join(', ')}`
  const parts: string[] = []
  if (outcome.failed.length > 0) parts.push(`failed (${outcome.failed.join(', ')})`)
  if (outcome.cancelled.length > 0) parts.push(`cancelled (${outcome.cancelled.join(', ')})`)
  return `checks finished: ${parts.length === 0 ? 'passed' : parts.join(', ')}`
}
