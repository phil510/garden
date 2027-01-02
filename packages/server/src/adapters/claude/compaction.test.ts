// Runs the commands Claude Code would run, as real subprocesses against fixture transcripts.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClaudeHarness, writeClaudeSettings, type ClaudeSettings } from './index.js'

let temp: string
let scratchpad: string
let transcript: string
let settings: ClaudeSettings

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'garden-claude-compaction-test-'))
  scratchpad = mkdtempSync(join(temp, 'scratchpad-'))
  transcript = join(temp, 'transcript.jsonl')
  const { compaction } = writeClaudeSettings(join(temp, "app dir's"))
  settings = JSON.parse(readFileSync(compaction, 'utf8')) as ClaudeSettings
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

const usage = (tokens: number) => ({
  type: 'assistant',
  message: { usage: { input_tokens: tokens, cache_read_input_tokens: 0, output_tokens: 0 } },
})
const boundary = { type: 'system', subtype: 'compact_boundary' }
const marker = () => join(scratchpad, '.compaction-warned')
const note = () => join(scratchpad, 'compaction-status.md')

function write(...records: unknown[]) {
  writeFileSync(transcript, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
}

function hook(event = 'PostToolUse', input: Record<string, unknown> = {}): string {
  const command = settings.hooks[event]!.at(-1)!.hooks[0]!.command
  return execFileSync('sh', ['-c', command], {
    input: JSON.stringify({
      hook_event_name: event,
      transcript_path: transcript,
      scratchpad_dir: scratchpad,
      context_window: { context_window_size: 1_000_000 },
      ...input,
    }),
    env: { ...process.env, ...settings.env },
    encoding: 'utf8',
  })
}

function warning(stdout: string) {
  return (
    JSON.parse(stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string }
    }
  ).hookSpecificOutput
}

describe('Claude compaction overlay', () => {
  it('follows the setting at each launch and resume', () => {
    let manageCompaction = true
    const harness = createClaudeHarness({
      appDir: join(temp, 'app'),
      logger: { warn: () => {} },
      readCommand: () => ['claude'],
      manageCompaction: () => manageCompaction,
      transcriptsDir: temp,
      roots: [],
      sessionsDir: temp,
    })
    const request = { id: 'garden', name: 'garden', cwd: temp, permissionMode: 'default' } as const
    const overlay = (command: readonly string[]) =>
      JSON.parse(
        readFileSync(command[command.indexOf('--settings') + 1]!, 'utf8'),
      ) as ClaudeSettings

    const on = overlay(harness.spawnCommand(request))
    expect(on.autoCompactEnabled).toBe(true)
    expect(JSON.stringify(on.hooks)).toContain('claude-compaction.cjs')
    expect(overlay(harness.resumeCommand(request))).toEqual(on)

    manageCompaction = false
    const off = overlay(harness.spawnCommand(request))
    expect(Object.keys(off)).toEqual(['hooks'])
    expect(JSON.stringify(off)).not.toContain('claude-compaction.cjs')
    expect(overlay(harness.resumeCommand(request))).toEqual(off)
  })
})

describe('Claude compaction warning', () => {
  it('fires once per cycle, across events', () => {
    write(usage(176_999))
    expect(hook()).toBe('')
    expect(existsSync(marker())).toBe(false)

    write(usage(177_000))
    const first = warning(hook('UserPromptSubmit'))
    expect(first.hookEventName).toBe('UserPromptSubmit')
    expect(first.additionalContext).toContain('177K')
    expect(first.additionalContext).toContain('compaction-status.md')
    expect(hook('PostToolUse')).toBe('')
    expect(hook('Stop')).toBe('')
  })

  it('comes earlier on a model with a smaller window', () => {
    write(usage(127_000))
    expect(hook()).toBe('')
    expect(
      warning(hook('PostToolUse', { context_window: { context_window_size: 200_000 } }))
        .additionalContext,
    ).toContain('127K')
  })

  it('uses the configured window when the event does not report one', () => {
    write(usage(177_000))
    expect(warning(hook('UserPromptSubmit', { context_window: undefined }))).toBeTruthy()
  })

  it('leaves subagent events alone, which carry the main session transcript', () => {
    write(usage(200_000))
    expect(hook('PostToolUse', { agent_id: 'agent-1' })).toBe('')
    expect(existsSync(marker())).toBe(false)
  })

  it('goes by the last reply, whichever way usage moved', () => {
    write(usage(190_000), usage(20_000))
    expect(hook()).toBe('')
    write(usage(20_000), usage(190_000))
    expect(hook()).not.toBe('')
  })

  it('treats a compaction after the last reply as an empty context', () => {
    write(usage(190_000), boundary)
    expect(hook()).toBe('')
    write(boundary, usage(190_000))
    expect(hook()).not.toBe('')
  })

  it('finds a reply that a very long record pushed out of the tail', () => {
    write(usage(190_000), { type: 'user', message: { content: 'x'.repeat(2 * 1024 * 1024) } })
    expect(hook()).not.toBe('')
  })

  it('stays silent when the transcript or scratchpad is missing', () => {
    expect(hook()).toBe('')
    write(usage(190_000))
    expect(hook('PostToolUse', { scratchpad_dir: undefined })).toBe('')
    expect(hook('PostToolUse', { scratchpad_dir: join(temp, 'missing') })).toBe('')
  })
})

describe('Claude compaction recovery', () => {
  it('points at the note without copying it, and re-arms the warning', () => {
    write(usage(190_000))
    expect(hook()).not.toBe('')
    writeFileSync(note(), 'PRIVATE NOTE CONTENT')

    const recovery = hook('SessionStart', { source: 'compact' })
    expect(recovery).toContain(note())
    expect(recovery).toContain('Read the file in full')
    expect(recovery).toContain('Re-check the available skills')
    expect(recovery).not.toContain('PRIVATE NOTE CONTENT')
    expect(hook()).not.toBe('')
  })

  it('says so when no note was written', () => {
    const recovery = hook('SessionStart', { source: 'compact' })
    expect(recovery).toContain('no "compaction-status.md" was written')
    expect(recovery).toContain('Re-check the available skills')
  })
})
