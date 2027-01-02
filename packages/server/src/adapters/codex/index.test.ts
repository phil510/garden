import { execFile } from 'node:child_process'
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createCodexHarness } from './index.js'
import { codexEndpointPath } from './launcher.js'
import { observeNativeStatus } from './nativeStatus.js'
import { createSessionIndex, indexHasCaughtUp } from './sessionIndex.js'
vi.mock('./nativeStatus.js', () => ({
  observeNativeStatus: vi.fn(() => ({ refresh: () => {}, close: () => {} })),
}))

function launch(command: readonly string[]): {
  terminalCommand: string[]
  backendCommand: string[]
  initialPrompt?: string
} {
  return JSON.parse(command[2]!) as {
    terminalCommand: string[]
    backendCommand: string[]
    initialPrompt?: string
  }
}

const nativeA = '01999999-aaaa-7777-bbbb-0123456789ab'
const nativeB = '01999999-aaaa-7777-bbbb-0123456789ac'
const logger = { warn: () => {} }
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'garden-codex-unit-'))
  const appDir = join(directory, 'app')
  const rollouts = join(directory, 'sessions')
  mkdirSync(rollouts)
  const instanceEnv = {
    GARDEN_HARNESS: 'codex',
    GARDEN_PORT: '49123',
    GARDEN_TMUX_SOCKET: 'isolated-codex',
    GARDEN_APP_DIR: appDir,
  }
  const options = {
    appDir,
    codexHome: directory,
    instanceEnv,
    transcriptRoots: [rollouts],
    manageCompaction: () => false,
    logger,
  }
  const pathA = join(rollouts, 'rollout-a.jsonl')
  const pathB = join(rollouts, 'rollout-b.jsonl')
  const hook = (overrides = {}) => ({
    session_id: nativeA,
    transcript_path: pathA,
    cwd: directory,
    hook_event_name: 'SessionStart',
    source: 'startup',
    ...overrides,
  })
  const publishEndpoint = (generation: string) => {
    mkdirSync(join(appDir, 'native-endpoints'), { recursive: true })
    writeFileSync(
      codexEndpointPath(appDir, 'garden'),
      JSON.stringify({
        version: 1,
        generation,
        endpoint: 'unix:///tmp/test.sock',
        pid: process.pid,
      }),
    )
  }
  return {
    directory,
    appDir,
    pathA,
    pathB,
    options,
    hook,
    publishEndpoint,
    close: () => rmSync(directory, { recursive: true, force: true }),
  }
}

describe('Codex lifecycle persistence', () => {
  it('recognizes an indexed title that confirms or follows a live observation', async () => {
    const f = fixture()
    try {
      const file = join(f.directory, 'session_index.jsonl')
      const readIndex = createSessionIndex(f.directory)
      const observedAt = Date.parse('2026-11-18T19:00:05Z')
      const live = { title: 'Observed title', observedAt }
      const row = (id: string, title: string, updatedAt: number) =>
        JSON.stringify({
          id,
          thread_name: title,
          updated_at: new Date(updatedAt).toISOString(),
        }) + '\n'
      writeFileSync(
        file,
        row(nativeA, 'Intermediate title', observedAt - 1) +
          row(nativeB, 'Later rename in another conversation', observedAt + 1),
      )
      expect(indexHasCaughtUp((await readIndex()).get(nativeA), live)).toBe(false)
      appendFileSync(file, row(nativeA, 'Observed title', observedAt - 1))
      expect(indexHasCaughtUp((await readIndex()).get(nativeA), live)).toBe(true)
      appendFileSync(file, row(nativeA, 'External rename', observedAt + 1))
      expect(indexHasCaughtUp((await readIndex()).get(nativeA), live)).toBe(true)
    } finally {
      f.close()
    }
  })

  it('uses the latest valid index row for the current binding without reading a rollout', async () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      const { sessionName } = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      harness.parseHook(f.hook(), 'garden')
      const index = join(f.directory, 'session_index.jsonl')
      expect(await harness.readSessionMetadata()).toMatchObject({
        names: { garden: sessionName },
        nativeTitles: {},
      })
      const row = (id: string, thread_name: string) =>
        JSON.stringify({ id, thread_name, updated_at: new Date().toISOString() }) + '\n'
      writeFileSync(index, row(nativeA, 'Original') + row(nativeB, 'Other thread'))
      expect((await harness.readSessionMetadata()).nativeTitles).toEqual({ garden: 'Original' })
      appendFileSync(index, row(nativeA, '  Renamed 🪴  ') + 'garbled\nnull\n')
      expect((await harness.readSessionMetadata()).nativeTitles).toEqual({
        garden: '  Renamed 🪴  ',
      })
      renameSync(index, f.pathA)
      expect(await harness.readSessionMetadata()).toMatchObject({
        names: { garden: sessionName },
        nativeTitles: { garden: '  Renamed 🪴  ' },
      })
      writeFileSync(index, row(nativeA, 'Original') + row(nativeA, ' ') + row(nativeB, 'Forked'))
      expect((await harness.readSessionMetadata()).nativeTitles).toEqual({})
      harness.parseHook(
        f.hook({ source: 'fork', session_id: nativeB, transcript_path: f.pathB }),
        'garden',
      )
      expect(await harness.readSessionMetadata()).toMatchObject({
        names: { garden: sessionName },
        nativeTitles: { garden: 'Forked' },
      })
    } finally {
      f.close()
    }
  })
  it('reserves names before launch, rolls failed reservations back, and retains names across rebinding', async () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      const failed = harness.beforeLaunch({ id: 'failed', cwd: f.directory })
      const pending = createCodexHarness(f.options)
      expect(pending.pendingSessions()).toEqual([{ id: 'failed', cwd: f.directory }])
      expect((await pending.readSessionMetadata()).names).toEqual({ failed: failed.sessionName })
      failed.rollback()
      expect((await createCodexHarness(f.options).readSessionMetadata()).names).toEqual({})
      const launched = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      expect(
        launch(harness.resumeCommand({ id: 'garden', cwd: f.directory })).terminalCommand,
      ).not.toContain('resume')
      harness.parseHook(f.hook(), 'garden')
      const nextCwd = join(f.directory, 'different-project')
      const cleared = harness.parseHook(
        f.hook({ session_id: nativeB, transcript_path: f.pathB, source: 'clear', cwd: nextCwd }),
        'garden',
      )
      expect(cleared?.conversationCleared).toBe(true)
      const restarted = createCodexHarness(f.options)
      expect(
        launch(restarted.resumeCommand({ id: 'garden', cwd: nextCwd })).terminalCommand,
      ).toEqual(expect.arrayContaining(['resume', nativeB]))
      const resumed = restarted.beforeLaunch({ id: 'garden', cwd: nextCwd })
      expect(resumed.sessionName).toBe(launched.sessionName)
      resumed.rollback()
      expect((await restarted.readSessionMetadata()).names).toEqual({
        garden: launched.sessionName,
      })
      expect(restarted.pendingSessions()).toEqual([])
    } finally {
      f.close()
    }
  })

  it('backfills version-1 pending and bound names without reclaiming an existing reservation', async () => {
    const f = fixture()
    try {
      const pending = {
        cwd: join(f.directory, 'Build Scripts!'),
        codexId: null,
        transcriptPath: null,
      }
      const bound = {
        cwd: join(f.directory, 'Data Tools'),
        codexId: nativeA,
        transcriptPath: f.pathA,
      }
      const candidate = createCodexHarness(f.options).beforeLaunch({
        id: 'pending',
        cwd: pending.cwd,
      })
      const aliasPath = join(f.appDir, 'codex-aliases.json')
      const reserved = { ...pending, name: candidate.sessionName }
      writeFileSync(
        aliasPath,
        JSON.stringify({ version: 1, sessions: { pending, bound, reserved } }),
      )

      const harness = createCodexHarness(f.options)
      const { names } = await harness.readSessionMetadata()
      expect(names['pending']).toMatch(/^build-scripts-/)
      expect(names['bound']).toMatch(/^data-tools-/)
      expect(names['reserved']).toBe(candidate.sessionName)
      expect(new Set(Object.values(names)).size).toBe(3)
      expect(JSON.parse(readFileSync(aliasPath, 'utf8'))).toEqual({
        version: 1,
        sessions: {
          pending: { ...pending, name: names['pending'] },
          bound: { ...bound, name: names['bound'] },
          reserved,
        },
      })
      expect((await createCodexHarness(f.options).readSessionMetadata()).names).toEqual(names)
    } finally {
      f.close()
    }
  })

  it('binds only the current backend generation while tool hooks cannot overwrite native status', () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      mkdirSync(join(f.appDir, 'native-endpoints'), { recursive: true })
      writeFileSync(
        codexEndpointPath(f.appDir, 'garden'),
        JSON.stringify({
          version: 1,
          generation: 'current',
          endpoint: 'unix:///tmp/test.sock',
          pid: process.pid,
        }),
      )
      expect(harness.parseHook(f.hook({ _garden_generation: 'old' }), 'garden')).toBeNull()
      expect(harness.parseHook(f.hook(), 'garden')).toBeNull()
      expect(harness.pendingSessions()).toHaveLength(1)
      expect(harness.parseHook(f.hook({ _garden_generation: 'current' }), 'garden')).not.toBeNull()
      const persisted = JSON.parse(readFileSync(join(f.appDir, 'codex-aliases.json'), 'utf8')) as {
        sessions: { garden: { backendGeneration: string } }
      }
      expect(persisted.sessions.garden.backendGeneration).toBe('current')
      for (const event of [
        'PermissionRequest',
        'PreToolUse',
        'PostToolUse',
        'Stop',
        'Interrupt',
        'UserPromptSubmit',
      ]) {
        expect(
          harness.parseHook(
            f.hook({ _garden_generation: 'current', hook_event_name: event }),
            'garden',
          )?.reported,
        ).toBeUndefined()
      }
      expect(
        harness.parseHook(
          f.hook({ _garden_generation: 'old', hook_event_name: 'SessionEnd' }),
          'garden',
        ),
      ).toBeNull()
    } finally {
      f.close()
    }
  })

  it('rejects foreign paths, unknown garden ids and another session claiming the same native binding', () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      harness.beforeLaunch({ id: 'other', cwd: f.directory })
      expect(harness.parseHook(f.hook(), 'unknown')).toBeNull()
      expect(
        harness.parseHook(f.hook({ transcript_path: '/outside/secret.jsonl' }), 'garden'),
      ).toBeNull()
      expect(
        harness.parseHook(f.hook({ transcript_path: null }), 'garden')?.transcriptPath,
      ).toBeNull()
      expect(harness.pendingSessions()).toHaveLength(2)
      harness.parseHook(f.hook(), 'garden')
      expect(harness.parseHook(f.hook(), 'other')).toBeNull()
      expect(
        harness.parseHook(
          f.hook({ session_id: nativeB, transcript_path: f.pathB, source: 'resume' }),
          'garden',
        ),
      ).toBeNull()
      expect(
        harness.parseHook(f.hook({ session_id: nativeB, hook_event_name: 'Stop' }), 'garden'),
      ).toBeNull()
    } finally {
      f.close()
    }
  })

  it('resumes the same thread on a replacement path and records the new backend generation', async () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      const { sessionName } = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      f.publishEndpoint('original')
      harness.parseHook(f.hook({ _garden_generation: 'original', _garden_order: '12' }), 'garden')
      f.publishEndpoint('resumed')
      const resume = f.hook({
        source: 'resume',
        transcript_path: f.pathB,
        _garden_generation: 'resumed',
        _garden_order: '13',
      })

      expect(harness.parseHook({ ...resume, _garden_generation: 'original' }, 'garden')).toBeNull()
      expect(harness.parseHook({ ...resume, _garden_order: '12' }, 'garden')).toBeNull()
      expect(harness.parseHook({ ...resume, _garden_order: undefined }, 'garden')).toBeNull()
      expect(harness.parseHook({ ...resume, source: 'startup' }, 'garden')).toBeNull()
      harness.beforeLaunch({ id: 'other', cwd: f.directory })
      harness.parseHook(f.hook({ session_id: nativeB, transcript_path: f.pathB }), 'other')
      expect(harness.parseHook(resume, 'garden')).toBeNull()

      const replacement = join(f.options.transcriptRoots[0]!, 'replacement.jsonl')
      const hook = { ...resume, transcript_path: replacement }
      expect(harness.parseHook(hook, 'garden')).toMatchObject({
        sessionId: 'garden',
        transcriptPath: replacement,
        ended: false,
        resetConversation: true,
        conversationCleared: false,
      })
      expect(harness.parseHook(hook, 'garden')?.resetConversation).toBeUndefined()
      expect(harness.parseHook({ ...hook, transcript_path: f.pathA }, 'garden')).toBeNull()
      expect(await harness.transcripts.listFiles()).toEqual([replacement, f.pathB])
      expect(JSON.parse(readFileSync(join(f.appDir, 'codex-aliases.json'), 'utf8'))).toMatchObject({
        sessions: {
          garden: {
            codexId: nativeA,
            name: sessionName,
            transcriptPath: replacement,
            bindingOrder: '13',
            backendGeneration: 'resumed',
          },
        },
      })
    } finally {
      f.close()
    }
  })

  it('ignores older binding retries while accepting an epoch order after process or machine restart', () => {
    const f = fixture()
    try {
      const first = createCodexHarness(f.options)
      first.beforeLaunch({ id: 'garden', cwd: f.directory })
      first.parseHook(f.hook({ _garden_order: '1794787200000001' }), 'garden')
      const second = createCodexHarness(f.options)
      second.parseHook(
        f.hook({
          session_id: nativeB,
          transcript_path: f.pathB,
          source: 'clear',
          _garden_order: '1794873600000001',
        }),
        'garden',
      )
      expect(second.parseHook(f.hook({ _garden_order: '1794787200000001' }), 'garden')).toBeNull()
      expect(
        second.parseHook(
          f.hook({
            session_id: nativeB,
            transcript_path: f.pathB,
            source: 'clear',
            _garden_order: '1794873600000001',
          }),
          'garden',
        )?.conversationCleared,
      ).toBe(false)
      expect(
        launch(createCodexHarness(f.options).resumeCommand({ id: 'garden', cwd: f.directory }))
          .terminalCommand,
      ).toContain(nativeB)
    } finally {
      f.close()
    }
  })
})

describe('Codex bound transcript reads', () => {
  it('invalidates an in-flight read on observer rebind and rejects a replay of the old binding', async () => {
    const f = fixture()
    try {
      writeFileSync(f.pathA, '')
      let entered!: () => void
      let release!: () => void
      const reading = new Promise<void>((resolve) => {
        entered = resolve
      })
      const waitForRebind = new Promise<void>((resolve) => {
        release = resolve
      })
      const harness = createCodexHarness({
        ...f.options,
        readText: async (path) => {
          entered()
          await waitForRebind
          return readFileSync(path, 'utf8')
        },
      })
      const { sessionName } = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      f.publishEndpoint('live')
      const oldHook = f.hook({
        source: 'resume',
        _garden_generation: 'live',
        _garden_order: '12',
      })
      harness.parseHook(oldHook, 'garden')
      harness.beforeLaunch({ id: 'other', cwd: f.directory })
      const claimed = join(f.options.transcriptRoots[0]!, 'other.jsonl')
      harness.parseHook(f.hook({ session_id: nativeB, transcript_path: claimed }), 'other')
      harness.observeStatus(() => {})
      const [observer] = vi.mocked(observeNativeStatus).mock.lastCall!
      const binding = observer.bindings().find(({ id }) => id === 'garden')!
      const read = harness.transcripts.readRecord(f.pathA)
      await reading

      expect(observer.rebind!(binding, '/outside/rollout.jsonl', false)).toBeNull()
      expect(observer.rebind!(binding, claimed, false)).toBeNull()
      observer.onTitle!(binding, 'Newest title from the replacement connection')
      const rebound = observer.rebind!(binding, f.pathB, true)
      release()

      expect(await read).toBeNull()
      expect(rebound).toMatchObject({
        id: 'garden',
        cwd: f.directory,
        codexId: nativeA,
        transcriptPath: f.pathB,
        backendGeneration: 'live',
      })
      expect((await harness.readSessionMetadata()).nativeTitles).toEqual({
        garden: 'Newest title from the replacement connection',
      })
      expect(observer.rebind!(binding, f.pathA, false)).toBeNull()
      expect(harness.parseHook(oldHook, 'garden')).toBeNull()
      expect(harness.transcripts.accepts(f.pathA)).toBe(false)
      expect(harness.transcripts.accepts(f.pathB)).toBe(true)
      expect(JSON.parse(readFileSync(join(f.appDir, 'codex-aliases.json'), 'utf8'))).toMatchObject({
        sessions: {
          garden: {
            cwd: f.directory,
            name: sessionName,
            codexId: nativeA,
            transcriptPath: f.pathB,
            bindingOrder: '12',
            backendGeneration: 'live',
          },
        },
      })
    } finally {
      f.close()
    }
  })

  it('discards a delayed Resume spool entry after observing a newer rollout', async () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      f.publishEndpoint('live')
      harness.parseHook(f.hook({ _garden_generation: 'live', _garden_order: '12' }), 'garden')

      const spool = join(f.appDir, 'codex-session-start-spool')
      mkdirSync(spool)
      const resume = f.hook({
        source: 'resume',
        transcript_path: f.pathB,
        _garden_generation: 'live',
        _garden_order: '13',
      })
      writeFileSync(
        join(spool, 'delayed.jsonl'),
        JSON.stringify({ gardenSessionId: 'garden', payload: resume }),
      )

      const latest = join(f.options.transcriptRoots[0]!, 'rollout-c.jsonl')
      harness.observeStatus(() => {})
      const [observer] = vi.mocked(observeNativeStatus).mock.lastCall!
      expect(observer.rebind!(observer.bindings()[0]!, latest, false)?.transcriptPath).toBe(latest)

      const restarted = createCodexHarness(f.options)
      expect(restarted.replaySpool()).toEqual([])
      expect(readdirSync(spool)).toEqual([])
      expect(await restarted.transcripts.listFiles()).toEqual([latest])

      const next = join(f.options.transcriptRoots[0]!, 'rollout-d.jsonl')
      const order = Math.floor((performance.timeOrigin + performance.now() + 1) * 1000).toString()
      expect(
        restarted.parseHook({ ...resume, transcript_path: next, _garden_order: order }, 'garden'),
      ).toMatchObject({ transcriptPath: next, resetConversation: true })
    } finally {
      f.close()
    }
  })

  it('reads records written before binding, lists only bound files, and invalidates reads overtaken by clear', async () => {
    const f = fixture()
    try {
      const contents = [
        JSON.stringify({ type: 'session_meta', payload: { id: nativeA, cwd: f.directory } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: 'before binding' },
        }),
        ' '.repeat(140_000),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'earlier answer' },
        }),
      ].join('\n')
      writeFileSync(f.pathA, contents)
      writeFileSync(join(f.options.transcriptRoots[0]!, 'subagent.jsonl'), contents)
      let release: (() => void) | undefined
      let reading: (() => void) | undefined
      const entered = new Promise<void>((resolve) => {
        reading = resolve
      })
      const harness = createCodexHarness({
        ...f.options,
        readText: async (path) => {
          const text = readFileSync(path, 'utf8')
          reading?.()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return text
        },
      })
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      harness.parseHook(f.hook(), 'garden')
      expect(await harness.transcripts.listFiles()).toEqual([f.pathA])
      const read = harness.transcripts.readRecord(f.pathA)
      await entered
      harness.parseHook(
        f.hook({ session_id: nativeB, transcript_path: f.pathB, source: 'clear' }),
        'garden',
      )
      release!()
      expect(await read).toBeNull()
      expect(harness.transcripts.accepts(f.pathA)).toBe(false)
      expect(harness.transcripts.accepts(f.pathB)).toBe(true)
      const restored = createCodexHarness(f.options)
      writeFileSync(f.pathB, contents)
      expect((await restored.transcripts.readRecord(f.pathB))?.record).toMatchObject({
        sessionId: 'garden',
        lastPrompt: 'before binding',
        recap: 'earlier answer',
      })
    } finally {
      f.close()
    }
  })
})

describe('compaction overlay', () => {
  const overlay = (command: readonly string[]) =>
    launch(command).backendCommand.filter((arg) => /^(hooks\.|model_)/.test(arg))

  it('follows the setting at each launch and resume', () => {
    const f = fixture()
    try {
      let manageCompaction = true
      const harness = createCodexHarness({ ...f.options, manageCompaction: () => manageCompaction })
      const request = { id: 'garden', cwd: f.directory }
      harness.beforeLaunch(request)
      harness.parseHook(f.hook(), 'garden')
      const on = overlay(harness.spawnCommand(request))
      expect(on).toContain('model_auto_compact_token_limit=217000')
      expect(on.join()).toContain('codex-compaction.mjs')
      expect(overlay(harness.resumeCommand(request))).toEqual(on)

      manageCompaction = false
      const off = overlay(harness.spawnCommand(request))
      expect(off.join()).not.toMatch(/model_|codex-compaction/)
      expect(overlay(harness.resumeCommand(request))).toEqual(off)
    } finally {
      f.close()
    }
  })

  it('keeps the status hooks first and unchanged, so switching compaction keeps their approval', () => {
    const f = fixture()
    try {
      const request = { id: 'garden', cwd: f.directory }
      const hooks = (manageCompaction: boolean) =>
        overlay(
          createCodexHarness({
            ...f.options,
            manageCompaction: () => manageCompaction,
          }).spawnCommand(request),
        ).filter((arg) => arg.startsWith('hooks.'))
      const on = hooks(true)
      const off = hooks(false)
      expect(on).toHaveLength(off.length)
      off.forEach((value, index) => expect(on[index]).toContain(value.slice(0, -1)))
    } finally {
      f.close()
    }
  })
})

describe('actual generated Codex hook commands', () => {
  it('durably spools only a failed SessionStart, replays it once and keeps a failed replay retryable', async () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      const args = launch(harness.spawnCommand({ id: 'garden', cwd: f.directory })).backendCommand
      const overlay = args.find((arg) => arg.startsWith('hooks.SessionStart='))!
      const command = JSON.parse(overlay.match(/command=(.*),timeout=/)![1]!) as string
      const execute = (payload: unknown) =>
        new Promise<void>((resolve, reject) => {
          const child = execFile(
            'sh',
            ['-c', command],
            {
              env: { ...process.env, GARDEN_SESSION_ID: 'garden', GARDEN_PORT: '1' },
              timeout: 5000,
            },
            (error) => (error ? reject(new Error(error.message)) : resolve()),
          )
          child.stdin!.end(JSON.stringify(payload))
        })
      await execute(f.hook())
      const spool = join(f.appDir, 'codex-session-start-spool')
      expect(readdirSync(spool)).toHaveLength(1)
      await execute(f.hook({ hook_event_name: 'Stop' }))
      expect(readdirSync(spool)).toHaveLength(1)
      const restarted = createCodexHarness(f.options)
      expect(restarted.replaySpool()).toHaveLength(1)
      expect(readdirSync(spool)).toEqual([])
      expect(restarted.replaySpool()).toEqual([])
      expect(
        launch(restarted.resumeCommand({ id: 'garden', cwd: f.directory })).terminalCommand,
      ).toContain(nativeA)
      writeFileSync(join(spool, 'broken.jsonl'), '{broken')
      restarted.replaySpool()
      expect(readdirSync(spool)).toEqual(['broken.jsonl'])
    } finally {
      f.close()
    }
  })
})

describe('message delivery', () => {
  it('passes message bytes as one queue argument without running shell metacharacters', async () => {
    const f = fixture()
    try {
      const recorder = join(f.directory, 'record.cjs')
      const output = join(f.directory, 'args.json')
      writeFileSync(
        recorder,
        'require("node:fs").writeFileSync(process.argv[2],JSON.stringify(process.argv.slice(3)))',
      )
      const harness = createCodexHarness({
        ...f.options,
        command: [process.execPath, recorder, output],
      })
      harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      harness.parseHook(f.hook(), 'garden')
      mkdirSync(join(f.appDir, 'native-endpoints'), { recursive: true })
      writeFileSync(
        codexEndpointPath(f.appDir, 'garden'),
        JSON.stringify({
          version: 1,
          generation: 'launch',
          endpoint: 'unix:///tmp/test.sock',
          pid: process.pid,
        }),
      )
      const message = "literal `touch nope` $(touch nope) ' \n Enter"
      await harness.sendMessage('garden', message)
      expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual([
        'queue',
        '--remote',
        'unix:///tmp/test.sock',
        '--thread',
        nativeA,
        `--message=${message}`,
      ])
    } finally {
      f.close()
    }
  })
})

describe('launch status ordering', () => {
  it('keeps pending sessions waiting and bound resumes unknown despite hook activity', () => {
    const f = fixture()
    try {
      const harness = createCodexHarness(f.options)
      const initial = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      expect(initial.registrationStatus()?.status).toBe('waiting')
      harness.parseHook(f.hook(), 'garden')
      harness.parseHook(f.hook({ hook_event_name: 'PreToolUse' }), 'garden')
      expect(
        harness.beforeLaunch({ id: 'garden', cwd: f.directory }).registrationStatus()?.status,
      ).toBe('unknown')
      const resumed = harness.beforeLaunch({ id: 'garden', cwd: f.directory })
      harness.parseHook(f.hook({ hook_event_name: 'UserPromptSubmit' }), 'garden')
      expect(resumed.registrationStatus()?.status).toBe('unknown')
    } finally {
      f.close()
    }
  })
})

it('hands the initial prompt to the launcher on spawn and never on resume', () => {
  const f = fixture()
  try {
    const harness = createCodexHarness(f.options)
    const request = { id: 'garden', cwd: f.directory, prompt: '$pr-walkthrough 12' }
    harness.beforeLaunch(request)
    expect(launch(harness.spawnCommand(request)).initialPrompt).toBe('$pr-walkthrough 12')
    expect(launch(harness.spawnCommand({ id: 'garden', cwd: f.directory }))).not.toHaveProperty(
      'initialPrompt',
    )
    expect(launch(harness.resumeCommand(request))).not.toHaveProperty('initialPrompt')
  } finally {
    f.close()
  }
})

it('reads the current command for every new and resumed launch', () => {
  const f = fixture()
  try {
    let command = ['initial-codex']
    const harness = createCodexHarness({ ...f.options, readCommand: () => command })
    const request = { id: 'garden', cwd: f.directory }
    harness.beforeLaunch(request)
    expect(launch(harness.spawnCommand(request)).terminalCommand[0]).toBe('initial-codex')
    command = ['updated-codex', '--flag']
    expect(launch(harness.spawnCommand(request)).terminalCommand.slice(0, 2)).toEqual(command)
    expect(launch(harness.resumeCommand(request)).terminalCommand.slice(0, 2)).toEqual(command)
    harness.parseHook(f.hook(), 'garden')
    expect(launch(harness.resumeCommand(request)).terminalCommand.slice(0, 3)).toEqual([
      ...command,
      'resume',
    ])
  } finally {
    f.close()
  }
})

it('supplies each private backend its own shell context without replacing user policy', () => {
  const f = fixture()
  try {
    const instanceEnv = {
      ...f.options.instanceEnv,
      GARDEN_APP_DIR: `${f.appDir}/quotes " slash \\ newline\n dollar $()`,
    }
    const command = [
      'codex',
      '-c',
      'shell_environment_policy.inherit="core"',
      '-c',
      'shell_environment_policy.include_only=["PATH"]',
      '-c',
      'shell_environment_policy.set.USER_VALUE="keep"',
    ]
    const harness = createCodexHarness({ ...f.options, instanceEnv, command })
    const request = { id: 'garden', cwd: f.directory }
    harness.beforeLaunch(request)
    const pendingResume = harness.resumeCommand(request)
    harness.parseHook(f.hook(), request.id)
    for (const [id, generated] of [
      ['other-session', harness.spawnCommand({ ...request, id: 'other-session' })],
      [request.id, pendingResume],
      [request.id, harness.resumeCommand(request)],
    ] as const) {
      const { backendCommand, terminalCommand } = launch(generated)
      expect(backendCommand.slice(0, command.length + 1)).toEqual([...command, 'app-server'])
      const addedOverrides = backendCommand
        .slice(command.length + 1)
        .filter((arg) => arg.startsWith('shell_environment_policy.'))
      const context = Object.fromEntries(
        addedOverrides.map((override) => {
          expect(backendCommand[backendCommand.indexOf(override) - 1]).toBe('-c')
          const equals = override.indexOf('=')
          return [
            override.slice('shell_environment_policy.set.'.length, equals),
            JSON.parse(override.slice(equals + 1)) as string,
          ]
        }),
      )
      expect(context).toEqual({ ...instanceEnv, GARDEN_SESSION_ID: id })
      expect(terminalCommand.slice(0, command.length)).toEqual(command)
      expect(terminalCommand.some((arg) => addedOverrides.includes(arg))).toBe(false)
    }
  } finally {
    f.close()
  }
})
