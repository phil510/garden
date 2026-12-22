// Exercises pipeline-eligibility.sh as a real subprocess. Each reading spawns dozens of processes,
// so the behavior runs once and the Codex copy is held identical. Fake `gh`, `date` and `sleep` on
// PATH share a clock file, so retries run instantly.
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
echo $(($(cat "$FAKE_DIR/clock") + $1)) > "$FAKE_DIR/clock"
`

const iso = (offset: number): string =>
  new Date((START + offset) * 1000).toISOString().replace('.000Z', 'Z')

function check(name: string, bucket: string) {
  return { name, bucket }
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

interface Thread {
  resolved?: boolean
  last: string | null
  url: string
  id?: string
}

/** The GraphQL reading: the review threads, and when the PR was last marked ready. */
function threads(...nodes: Thread[]) {
  return threadsReadyAt(null, ...nodes)
}

function threadsReadyAt(ready: string | null, ...nodes: Thread[]) {
  return {
    data: {
      viewer: { login: 'me' },
      repository: {
        pullRequest: {
          timelineItems: { nodes: ready === null ? [] : [{ createdAt: ready }] },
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

const pushed = (offset: number) => [{ after: HEAD, timestamp: iso(offset) }]

/** Every reading that makes a PR pass. */
const GREEN: Github = {
  view: view(),
  headAfter: { headRefOid: HEAD },
  checks: [check('build', 'pass'), check('docs', 'skipping')],
  threads: threads(),
  activity: pushed(-20 * MINUTE),
}

const NO_CHECKS: Github = {
  view: view({ statusCheckRollup: [] }),
  checks: null,
  workflows: { total_count: 0 },
  activity: pushed(-11 * MINUTE),
}

it.each(['_common.sh', 'pipeline-eligibility.sh'])(
  'ship-it %s is the same in both packages',
  (script) => {
    const [claude, codex] = ['garden-claude', 'garden-codex'].map((plugin) =>
      readFileSync(scriptPath(plugin, script), 'utf8'),
    )
    expect(codex).toBe(claude)
  },
)

describe('ship-it pipeline-eligibility.sh', { timeout: 30_000 }, () => {
  afterEach(() => {
    cleanupTempDirs()
  })

  /** A pipeline whose PR answers with GREEN, overridden from each offset (in seconds) onward. */
  function pipeline(
    phases: Record<number, Github> = {},
    { pr = 'https://github.com/o/r/pull/7' } = {},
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

    const run = () => {
      const path = scriptPath('garden-claude', 'pipeline-eligibility.sh')
      const { status, stdout, stderr } = spawnSync(path, ['--worktree', dir], {
        encoding: 'utf8',
        env: {
          ...process.env,
          FAKE_DIR: dir,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      })
      const elapsed = Number(readFileSync(join(dir, 'clock'), 'utf8')) - START
      return { status, stdout, stderr, elapsed }
    }
    const eligibility = () => {
      const result = run()
      expect(result).toMatchObject({ status: 0, stderr: '' })
      return {
        ...(JSON.parse(result.stdout) as Record<string, unknown>),
        elapsed: result.elapsed,
      }
    }
    return {
      run,
      eligibility,
      event: (file: string, body: string) => {
        writeFileSync(join(stateDir, 'events', file), body)
      },
    }
  }

  it('passes when every condition holds, naming the head it read', () => {
    expect(pipeline().eligibility()).toMatchObject({
      result: 'pass',
      head: HEAD,
      no_ci: false,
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
      conditions: {
        checks: { status: 'action', detail: { failed: ['fail'], pending: ['pending'] } },
      },
    })
    expect(withChecks('CLEAN', 'pass', 'cancel')).toMatchObject({
      result: 'action',
      conditions: { checks: { status: 'action', detail: { cancelled: ['cancel'] } } },
    })
    expect(withChecks('UNSTABLE', 'pass', 'cancel', 'pending')).toMatchObject({
      result: 'settling',
      conditions: {
        merge_state: { status: 'settling' },
        checks: { status: 'settling', detail: { cancelled: ['cancel'], pending: ['pending'] } },
      },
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
      { activity: pushed(-9 * MINUTE) },
      { threads: threadsReadyAt(iso(-9 * MINUTE)) },
      { view: view({ statusCheckRollup: [], mergeable: 'UNKNOWN' }) },
    ]) {
      expect(pipeline({ 0: { ...NO_CHECKS, ...override } }).eligibility()).toMatchObject({
        result: 'settling',
        no_ci: false,
        conditions: { checks: { status: 'settling' } },
      })
    }
  })

  it('trusts no check result until three minutes after the push or the ready flip', () => {
    const failed = { checks: [check('build', 'fail')] }
    for (const recent of [
      { activity: pushed(-2 * MINUTE) },
      { threads: threadsReadyAt(iso(-2 * MINUTE)) },
      { ...failed, threads: threadsReadyAt(iso(-2 * MINUTE)) },
    ]) {
      expect(pipeline({ 0: recent }).eligibility()).toMatchObject({
        result: 'settling',
        conditions: { checks: { status: 'settling', detail: { reason: 'recent' } } },
      })
    }
    expect(
      pipeline({ 0: { threads: threadsReadyAt(iso(-3 * MINUTE)) } }).eligibility(),
    ).toMatchObject({ result: 'pass' })
  })

  it('says when checks are overdue, since their report may already have come', () => {
    const checksDetail = (github: Github) => pipeline({ 0: github }).eligibility()
    const pending = { checks: [check('build', 'pending')] }
    const failing = { checks: [check('build', 'pending'), check('lint', 'fail')] }
    const noChecks = { ...NO_CHECKS, workflows: { total_count: 1 } }
    for (const [github, reason, overdue] of [
      [{ ...pending, activity: pushed(-29 * MINUTE) }, 'pending', false],
      [{ ...pending, activity: pushed(-30 * MINUTE) }, 'pending', true],
      [{ ...failing, activity: pushed(-30 * MINUTE) }, 'failed', true],
      [{ ...noChecks, activity: pushed(-9 * MINUTE) }, 'none', false],
      [{ ...noChecks, activity: pushed(-10 * MINUTE) }, 'none', true],
    ] as const) {
      expect(checksDetail(github)).toMatchObject({
        conditions: { checks: { detail: { reason, overdue } } },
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
      { activity: null },
      { activity: [{ after: 'b'.repeat(40), timestamp: iso(-60 * MINUTE) }] },
    ]
    for (const failure of failures) {
      const result = pipeline({ 0: failure }).run()
      expect(result, JSON.stringify(failure)).toMatchObject({ status: 2, stdout: '' })
      expect(result.stderr).toContain('error:')
    }
  })

  it('exits 2 when workflow.md records no PR yet', () => {
    const result = pipeline({}, { pr: '<populated by implementer>' }).run()
    expect(result).toMatchObject({ status: 2, stdout: '' })
  })

  it('retries an UNKNOWN mergeability for a minute, then reports it', () => {
    const unknown = { view: view({ mergeStateStatus: 'UNKNOWN' }) }
    expect(pipeline({ 0: unknown, 20: { view: view() } }).eligibility()).toMatchObject({
      result: 'pass',
      elapsed: 20,
    })
    expect(pipeline({ 0: unknown }).eligibility()).toMatchObject({
      result: 'settling',
      conditions: { merge_state: { status: 'settling' } },
      elapsed: MINUTE,
    })
  })

  it('does not wait on anything else that is settling', () => {
    const pr = pipeline({
      0: { view: view({ mergeStateStatus: 'BLOCKED' }), checks: [check('build', 'pending')] },
    })
    expect(pr.eligibility()).toMatchObject({ result: 'settling', elapsed: 0 })
  })
})
