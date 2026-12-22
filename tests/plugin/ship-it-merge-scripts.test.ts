// Exercises pipeline-eligibility.sh and pipeline-checks-wait.sh as real subprocesses. Each reading
// spawns dozens of processes, so the behavior runs once and the Codex copies are held identical.
// Fake `gh`, `date` and `sleep` on PATH share a clock file, so waits run instantly.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTempDirs, tempDirectory } from './support/temp-directories.js'

const scriptPath = (plugin: string, script: string): string =>
  join(import.meta.dirname, '../../plugins', plugin, 'skills/ship-it/scripts', script)
/** Epoch seconds of 2027-01-15T08:00:00Z, when every scenario starts. */
const START = 1_800_000_000
const HEAD = 'a'.repeat(40)
const MINUTE = 60

/** What fake gh answers, keyed by the read. An absent or null answer makes that gh call fail. */
interface Github {
  view?: Record<string, unknown> | null
  headAfter?: Record<string, unknown> | null
  checks?: Record<string, unknown>[] | null
  threads?: unknown
  workflows?: unknown
  activity?: unknown
}

const FAKE_GH = `#!/usr/bin/env bash
case "$*" in
  'pr view '*' --json headRefOid') key=headAfter ;;
  'pr view '*) key=view ;;
  'pr checks '*) key=checks ;;
  'api graphql --paginate '*) key=threads ;;
  'api repos/o/r/actions/workflows') key=workflows ;;
  'api -X GET repos/o/r/activity -f ref=refs/heads/feat/x') key=activity ;;
  *) echo "unexpected gh call: $*" >&2; exit 64 ;;
esac
echo 'hint: noise on stderr' >&2
jq -ce --argjson now "$(cat "$FAKE_DIR/clock")" --arg key "$key" \\
  '[.[] | select(.at <= $now) | .github] | add | .[$key]' \\
  "$FAKE_DIR/phases.json" || { echo "gh: $key failed" >&2; exit 1; }
`
const FAKE_DATE = `#!/usr/bin/env bash
if [ "$*" = '+%s' ]; then cat "$FAKE_DIR/clock"; else exec /bin/date "$@"; fi
`
const FAKE_SLEEP = `#!/usr/bin/env bash
echo $(($(cat "$FAKE_DIR/clock") + $1 * \${FAKE_SLEEP_FACTOR:-1})) > "$FAKE_DIR/clock"
`

const iso = (offset: number): string =>
  new Date((START + offset) * 1000).toISOString().replace('.000Z', 'Z')

function check(name: string, bucket: string, startedAt = iso(-60 * MINUTE)) {
  return { name, bucket, startedAt }
}

function view(overrides: Record<string, unknown> = {}) {
  return {
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
    headRefName: 'feat/x',
    headRefOid: HEAD,
    statusCheckRollup: [{}],
    ...overrides,
  }
}

function threads(
  ...nodes: { resolved?: boolean; last: string | null; url: string; id?: string }[]
) {
  return {
    data: {
      viewer: { login: 'me' },
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: nodes.map(({ resolved = false, last, url, id = '1' }) => ({
              isResolved: resolved,
              comments: {
                nodes: [
                  { author: last === null ? null : { login: last }, url, fullDatabaseId: id },
                ],
              },
            })),
          },
        },
      },
    },
  }
}

/** Every reading that makes a PR pass. */
const GREEN: Github = {
  view: view(),
  headAfter: { headRefOid: HEAD },
  checks: [check('build', 'pass'), check('docs', 'skipping')],
  threads: threads(),
}

const NO_CHECKS: Github = {
  view: view({ statusCheckRollup: [] }),
  checks: null,
  workflows: { total_count: 0 },
  activity: [{ after: HEAD, timestamp: iso(-11 * MINUTE) }],
}

it.each(['_common.sh', 'pipeline-eligibility.sh', 'pipeline-checks-wait.sh'])(
  'ship-it %s is the same in both packages',
  (script) => {
    const [claude, codex] = ['garden-claude', 'garden-codex'].map((plugin) =>
      readFileSync(scriptPath(plugin, script), 'utf8'),
    )
    expect(codex).toBe(claude)
  },
)

describe('ship-it merge scripts', { timeout: 30_000 }, () => {
  afterEach(() => {
    cleanupTempDirs()
  })

  /** A pipeline whose PR answers with GREEN, overridden from each offset (in seconds) onward.
   * A sleepFactor above 1 reaches the deadline in fewer passes, each of which spawns many processes. */
  function pipeline(
    phases: Record<number, Github> = {},
    { pr = 'https://github.com/o/r/pull/7', sleepFactor = 1 } = {},
  ) {
    const dir = tempDirectory('garden-ship-it-merge-test-')
    const stateDir = join(dir, '.ship-it/feat/x')
    mkdirSync(join(stateDir, 'events'), { recursive: true })
    writeFileSync(join(dir, '.ship-it/active'), 'feat/x\n')
    writeFileSync(
      join(stateDir, 'workflow.md'),
      `**Status:** active\n**PR:** ${pr}\n\n## Stages\n- [ ] 3. Finish\n\n## Annotations\n`,
    )
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    for (const [name, body] of [
      ['gh', FAKE_GH],
      ['date', FAKE_DATE],
      ['sleep', FAKE_SLEEP],
    ] as const) {
      writeFileSync(join(bin, name), body)
      chmodSync(join(bin, name), 0o755)
    }
    writeFileSync(join(dir, 'clock'), String(START))
    writeFileSync(
      join(dir, 'phases.json'),
      JSON.stringify([
        { at: START, github: GREEN },
        ...Object.entries(phases).map(([at, github]) => ({ at: START + Number(at), github })),
      ]),
    )

    const run = (script: string, ...args: string[]) => {
      const path = scriptPath('garden-claude', script)
      const { status, stdout, stderr } = spawnSync(path, ['--worktree', dir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          FAKE_DIR: dir,
          FAKE_SLEEP_FACTOR: String(sleepFactor),
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      })
      const elapsed = Number(readFileSync(join(dir, 'clock'), 'utf8')) - START
      return { status, stdout, stderr, elapsed }
    }
    const json = (script: string, ...args: string[]) => {
      const result = run(script, ...args)
      expect(result).toMatchObject({ status: 0, stderr: '' })
      return {
        ...(JSON.parse(result.stdout) as Record<string, unknown>),
        elapsed: result.elapsed,
      }
    }
    return {
      run,
      eligibility: (...args: string[]) => json('pipeline-eligibility.sh', ...args),
      checksWait: (...args: string[]) => json('pipeline-checks-wait.sh', ...args),
      event: (file: string, body: string) => {
        writeFileSync(join(stateDir, 'events', file), body)
      },
    }
  }

  describe('pipeline-eligibility.sh', () => {
    it('passes when every condition holds, naming the head it read', () => {
      expect(pipeline().eligibility()).toMatchObject({
        result: 'pass',
        head: HEAD,
        no_ci: false,
        timed_out: false,
      })
    })

    it.each([
      ['a closed PR', { state: 'CLOSED' }, 'pr', 'action'],
      ['a draft', { isDraft: true }, 'pr', 'action'],
      [
        'a conflict',
        { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
        'merge_state',
        'action',
      ],
      ['a branch behind its base', { mergeStateStatus: 'BEHIND' }, 'merge_state', 'action'],
      ['mergeability still computing', { mergeStateStatus: 'UNKNOWN' }, 'merge_state', 'settling'],
      ['branch protection', { mergeStateStatus: 'BLOCKED' }, 'merge_state', 'settling'],
    ])('reports %s', (_label, overrides, condition, status) => {
      expect(pipeline({ 0: { view: view(overrides) } }).eligibility()).toMatchObject({
        result: status,
        conditions: { [condition]: { status } },
      })
    })

    it('settles when the head moves during the reading', () => {
      const moved = pipeline({ 0: { headAfter: { headRefOid: 'b'.repeat(40) } } })
      expect(moved.eligibility()).toMatchObject({
        result: 'settling',
        conditions: { head: { status: 'settling' } },
      })
    })

    it('needs action on a failed or cancelled check, and settles on a pending one', () => {
      const withChecks = (mergeStateStatus: string, ...buckets: string[]) =>
        pipeline({
          0: { view: view({ mergeStateStatus }), checks: buckets.map((b) => check(b, b)) },
        }).eligibility()

      expect(withChecks('CLEAN', 'pass', 'pending', 'fail')).toMatchObject({
        result: 'action',
        conditions: { checks: { status: 'action', detail: { failed: ['fail'] } } },
      })
      expect(withChecks('CLEAN', 'pass', 'cancel')).toMatchObject({
        result: 'action',
        conditions: { checks: { status: 'action', detail: { cancelled: ['cancel'] } } },
      })
      expect(withChecks('UNSTABLE', 'pass', 'pending')).toMatchObject({
        result: 'settling',
        conditions: { merge_state: { status: 'settling' }, checks: { status: 'settling' } },
      })
    })

    it('reports action over settling when both are present', () => {
      const both = pipeline({
        0: { view: view({ mergeStateStatus: 'BLOCKED' }), checks: [check('build', 'fail')] },
      })
      expect(both.eligibility()).toMatchObject({ result: 'action' })
    })

    it('counts only unresolved threads whose last comment is someone else’s', () => {
      const pr = pipeline({
        0: {
          threads: threads(
            { last: 'alice', url: 'open' },
            { last: null, url: 'deleted-account' },
            { last: 'me', url: 'declined' },
            { last: 'alice', url: 'resolved', resolved: true },
          ),
        },
      })
      expect(pr.eligibility()).toMatchObject({
        result: 'action',
        conditions: { threads: { status: 'action', detail: ['open', 'deleted-account'] } },
      })
    })

    it('stops counting a thread once a reviewer has classified its last comment', () => {
      const pr = pipeline({
        0: { threads: threads({ last: 'bot', url: 'thanks', id: '4574740810' }) },
      })
      const observed = (id: string) =>
        `# Event\n\n## Observed IDs\n\n- review-comment: ${id} (author: bot)\n`
      const classified = '\n## Summary\n\nNoise.\n\n## Reviewer classification\n\nNone.\n'
      const held = { conditions: { threads: { status: 'action', detail: ['thanks'] } } }
      const file = '2027-01-15T07:00:00Z-activity.md'

      pr.event(file, observed('4574740810'))
      expect(pr.eligibility()).toMatchObject(held)
      pr.event(file, observed('457474081') + classified)
      expect(pr.eligibility()).toMatchObject(held)
      pr.event(file, observed('4574740810') + classified)
      expect(pr.eligibility()).toMatchObject({ result: 'pass' })
    })

    it('holds on an open escalation, an unclassified event or an unrouted fix', () => {
      const pr = pipeline()
      pr.event('2027-01-15T07:00:00Z-escalation.md', '# Event\n')
      pr.event('2027-01-15T07:01:00Z-activity.md', '# Event\n')
      const fix = '# Event\n## Reviewer classification\n**Disposition:** fix\n'
      pr.event('2027-01-15T07:02:00Z-activity.md', fix)
      expect(pr.eligibility()).toMatchObject({
        result: 'action',
        conditions: {
          pipeline: {
            detail: [
              'open escalation: 2027-01-15T07:00:00Z-escalation.md',
              'unclassified: 2027-01-15T07:01:00Z-activity.md',
              'fix findings with no fix round: 2027-01-15T07:02:00Z-activity.md',
            ],
          },
        },
      })

      pr.event('2027-01-15T07:00:00Z-escalation.md', '# Event\n## Resolution\nGo on.\n')
      pr.event(
        '2027-01-15T07:01:00Z-activity.md',
        '# Event\n## Reviewer classification\n**Disposition:** decline\n',
      )
      pr.event('2027-01-15T07:02:00Z-activity.md', `${fix}## Fix round 1\nDone.\n`)
      expect(pr.eligibility()).toMatchObject({ result: 'pass' })
    })

    it('takes no checks as no CI only without workflows, ten minutes after the push', () => {
      expect(pipeline({ 0: NO_CHECKS }).eligibility()).toMatchObject({
        result: 'pass',
        no_ci: true,
      })

      for (const override of [
        { workflows: { total_count: 1 } },
        { activity: [{ after: HEAD, timestamp: iso(-9 * MINUTE) }] },
        { activity: [{ after: 'b'.repeat(40), timestamp: iso(-60 * MINUTE) }] },
        { view: view({ statusCheckRollup: [], mergeable: 'UNKNOWN' }) },
      ]) {
        expect(pipeline({ 0: { ...NO_CHECKS, ...override } }).eligibility()).toMatchObject({
          result: 'settling',
          no_ci: false,
          conditions: { checks: { status: 'settling' } },
        })
      }
    })

    it('exits 2 with no reading when any gh call fails or returns something unusable', () => {
      const failures: Github[] = [
        { view: null },
        { view: {} },
        { headAfter: null },
        { checks: null },
        { checks: [check('build', 'brand-new-bucket')] },
        { threads: null },
        { threads: { data: { viewer: { login: 'me' }, repository: null } } },
        { ...NO_CHECKS, workflows: null },
        { ...NO_CHECKS, workflows: { message: 'nope' } },
        { ...NO_CHECKS, activity: null },
      ]
      for (const failure of failures) {
        const result = pipeline({ 0: failure }).run('pipeline-eligibility.sh')
        expect(result, JSON.stringify(failure)).toMatchObject({ status: 2, stdout: '' })
        expect(result.stderr).toContain('error:')
      }
    })

    it('exits 2 when workflow.md records no PR yet', () => {
      const result = pipeline({}, { pr: '<populated by implementer>' }).run(
        'pipeline-eligibility.sh',
      )
      expect(result).toMatchObject({ status: 2, stdout: '' })
    })

    it('--wait returns once nothing is settling', () => {
      const pr = pipeline({
        0: { view: view({ mergeStateStatus: 'BLOCKED' }) },
        [MINUTE]: { view: view() },
      })
      expect(pr.eligibility('--wait')).toMatchObject({
        result: 'pass',
        timed_out: false,
        elapsed: MINUTE,
      })
    })

    it('--wait rides out an UNSTABLE that was read just before the last check passed', () => {
      const pr = pipeline({
        0: { view: view({ mergeStateStatus: 'UNSTABLE' }) },
        30: { view: view() },
      })
      expect(pr.eligibility('--wait')).toMatchObject({ result: 'pass', elapsed: 30 })
    })

    it('--wait gives up at the deadline, still naming what is settling', () => {
      const pr = pipeline(
        { 0: { view: view({ mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }) } },
        { sleepFactor: 30 },
      )
      const result = pr.eligibility('--wait')
      expect(result).toMatchObject({ result: 'settling', timed_out: true, elapsed: 30 * MINUTE })
      expect(JSON.stringify(result)).toContain('REVIEW_REQUIRED')
    })
  })

  describe('pipeline-checks-wait.sh', () => {
    it('waits out pending checks and reports a pass', () => {
      const pr = pipeline({
        0: { checks: [check('build', 'pending')] },
        [MINUTE]: { checks: [check('build', 'pass')] },
      })
      expect(pr.checksWait()).toMatchObject({ outcome: 'passed', elapsed: MINUTE })
    })

    it('reports a failure at once, and a cancelled check only when nothing is pending', () => {
      const failed = pipeline({ 0: { checks: [check('build', 'fail'), check('e2e', 'pending')] } })
      expect(failed.checksWait()).toMatchObject({
        outcome: 'failed',
        failed: ['build'],
        pending: ['e2e'],
        elapsed: 0,
      })

      const cancelled = pipeline({
        0: { checks: [check('build', 'cancel'), check('e2e', 'pending')] },
        [MINUTE]: { checks: [check('build', 'cancel'), check('e2e', 'pass')] },
      })
      expect(cancelled.checksWait()).toMatchObject({
        outcome: 'cancelled',
        cancelled: ['build'],
        elapsed: MINUTE,
      })
    })

    it('reports a conflict instead of waiting for checks that will not run', () => {
      const pr = pipeline({
        0: { ...NO_CHECKS, view: view({ statusCheckRollup: [], mergeable: 'CONFLICTING' }) },
      })
      expect(pr.checksWait('--since', iso(0))).toMatchObject({ outcome: 'conflicting', elapsed: 0 })
    })

    it('reports no checks only once mergeability is known', () => {
      const pr = pipeline({
        0: { ...NO_CHECKS, view: view({ statusCheckRollup: [], mergeable: 'UNKNOWN' }) },
        [MINUTE]: NO_CHECKS,
      })
      expect(pr.checksWait()).toMatchObject({ outcome: 'none', elapsed: MINUTE })
    })

    it('times out naming the checks still pending', () => {
      const pr = pipeline({ 0: { checks: [check('build', 'pending')] } }, { sleepFactor: 30 })
      expect(pr.checksWait()).toMatchObject({
        outcome: 'timeout',
        pending: ['build'],
        elapsed: 30 * MINUTE,
      })
    })

    it('--since ignores draft-time results until a check starts after the flip', () => {
      const pr = pipeline({
        [MINUTE]: { checks: [check('build', 'pending', iso(50))] },
        [2 * MINUTE]: { checks: [check('build', 'fail', iso(50))] },
      })
      expect(pr.checksWait('--since', iso(0))).toMatchObject({
        outcome: 'failed',
        elapsed: 2 * MINUTE,
      })
    })

    it('--since accepts the draft-time results after three minutes', () => {
      expect(pipeline({}, { sleepFactor: 4 }).checksWait('--since', iso(0))).toMatchObject({
        outcome: 'passed',
        elapsed: 3 * MINUTE,
      })
    })

    it('rejects a --since that cannot be compared with check times', () => {
      const result = pipeline().run('pipeline-checks-wait.sh', '--since', '1800000000')
      expect(result).toMatchObject({ status: 1, stdout: '' })
    })

    it('exits 2 with no outcome when gh fails mid-wait', () => {
      const pr = pipeline({
        0: { checks: [check('build', 'pending')] },
        [MINUTE]: { checks: null },
      })
      const result = pr.run('pipeline-checks-wait.sh')
      expect(result).toMatchObject({ status: 2, stdout: '' })
      expect(result.stderr).toContain('gh: checks failed')
    })
  })
})
