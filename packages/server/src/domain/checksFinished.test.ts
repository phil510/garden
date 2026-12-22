import { describe, expect, it } from 'vitest'
import { advanceCheckRound, currentChecks, formatChecksOutcome } from './checksFinished.js'
import type { CheckRound, CurrentCheck } from './checksFinished.js'

const MIN = 60_000
const check = (name: string, result: CurrentCheck['result'], attempt = 1): CurrentCheck => ({
  name,
  result,
  key: `${name}:${result}@${String(attempt)}`,
})

/** Polls one head over time, carrying the round forward, and returns each poll's report. */
function poller() {
  let round: CheckRound | null = null
  let head = { headSha: 'a', draft: false }
  return (minute: number, checks: CurrentCheck[], next: Partial<typeof head> = {}) => {
    const current = { ...head, ...next }
    const result = advanceCheckRound({ ...head, round }, current, checks, minute * MIN)
    round = result.round
    head = current
    return result.outcome === null ? null : formatChecksOutcome(result.outcome)
  }
}

describe('advanceCheckRound', () => {
  it('holds a set that looks finished on a new head until its other runs could register', () => {
    const poll = poller()
    expect(poll(0, [check('cla', 'passed')])).toBeNull()
    expect(poll(1, [check('cla', 'passed'), check('build', 'pending')])).toBeNull()
    expect(poll(9, [check('cla', 'passed'), check('build', 'failed')])).toBe(
      'checks finished: failed (build)',
    )
  })

  it('reports failed and cancelled checks together', () => {
    const poll = poller()
    const checks = [check('build', 'failed'), check('e2e', 'cancelled'), check('lint', 'passed')]
    poll(0, checks)
    expect(poll(5, checks)).toBe('checks finished: failed (build), cancelled (e2e)')
  })

  it('reports no checks once, then the ones that turn up late', () => {
    const poll = poller()
    expect(poll(0, [])).toBeNull()
    expect(poll(9, [])).toBeNull()
    expect(poll(10, [])).toBe('no checks after 10 minutes')
    expect(poll(15, [])).toBeNull()
    expect(poll(20, [check('build', 'passed')])).toBe('checks finished: passed')
  })

  it('reports overdue checks once, then how they finished', () => {
    const poll = poller()
    poll(0, [check('build', 'pending')])
    expect(poll(29, [check('build', 'pending')])).toBeNull()
    expect(poll(30, [check('build', 'pending'), check('lint', 'passed')])).toBe(
      'checks still pending after 30 minutes: build',
    )
    expect(poll(60, [check('build', 'pending')])).toBeNull()
    expect(poll(65, [check('build', 'passed')])).toBe('checks finished: passed')
  })

  it('gives a re-run its own 30 minutes and reports it even with the same result', () => {
    const poll = poller()
    poll(0, [check('build', 'failed')])
    poll(5, [check('build', 'failed')])
    expect(poll(100, [check('build', 'pending', 2)])).toBeNull()
    expect(poll(105, [check('build', 'failed', 2)])).toBe('checks finished: failed (build)')
  })

  it('starts over on a new head', () => {
    const poll = poller()
    poll(0, [check('build', 'passed')])
    poll(5, [check('build', 'passed')])
    expect(poll(60, [], { headSha: 'b' })).toBeNull()
    expect(poll(70, [])).toBe('no checks after 10 minutes')
  })

  it('waits for the runs a ready flip starts', () => {
    const poll = poller()
    const draftRun = check('build', 'passed')
    poll(0, [draftRun], { draft: true })
    expect(poll(5, [draftRun], { draft: false })).toBeNull()
    expect(poll(10, [draftRun, check('e2e', 'pending')])).toBeNull()
    expect(poll(15, [draftRun, check('e2e', 'failed')])).toBe('checks finished: failed (e2e)')
  })

  it('does not start over when the PR goes back to draft', () => {
    const poll = poller()
    poll(0, [check('build', 'passed')])
    poll(5, [check('build', 'passed')])
    expect(poll(10, [check('build', 'passed')], { draft: true })).toBeNull()
    expect(poll(15, [check('build', 'passed')])).toBeNull()
  })
})

describe('currentChecks', () => {
  const run = (id: number, name: string, conclusion: string | null) => ({
    id,
    name,
    conclusion,
    completedAt: conclusion === null ? null : id,
  })
  const results = (checks: readonly CurrentCheck[]) => checks.map((c) => [c.name, c.result])

  it('sorts conclusions and status states into results', () => {
    const conclusions = ['success', 'skipped', 'neutral', 'timed_out', 'cancelled', null]
    const statuses = ['success', 'pending', 'error'].map((state) => ({
      context: state,
      state,
      updatedAt: 1,
    }))
    expect(
      currentChecks(
        conclusions.map((c, i) => run(i + 1, String(i), c)),
        statuses,
      ).map((c) => c.result),
    ).toEqual([
      'passed',
      'passed',
      'passed',
      'failed',
      'cancelled',
      'pending',
      'passed',
      'pending',
      'failed',
    ])
  })

  it('drops a cancelled run that a later run of the same name replaced, but not a failed one', () => {
    const runs = [
      run(1, 'build', 'cancelled'),
      run(2, 'build', 'success'),
      run(3, 'lint', 'failure'),
      run(4, 'lint', 'success'),
      run(5, 'e2e', 'cancelled'),
    ]
    expect(results(currentChecks(runs, []))).toEqual([
      ['build', 'passed'],
      ['lint', 'failed'],
      ['lint', 'passed'],
      ['e2e', 'cancelled'],
    ])
  })
})
