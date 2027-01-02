import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readClaudeSessionNames, readLiveClaudeSessions } from './index.js'

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'garden-claude-sessions-'))
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

describe('readClaudeSessionNames', () => {
  it('resolves to an empty map when the registry directory does not exist', async () => {
    await withTempDir(async (dir) => {
      expect(await readClaudeSessionNames(join(dir, 'missing'))).toEqual({ names: {}, skipped: 0 })
    })
  })

  it('reads a session id to name entry from a valid registry file', async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        join(dir, '1234.json'),
        JSON.stringify({ pid: 1234, sessionId: 'sid-1', name: 'garden-7a' }),
      )
      expect(await readClaudeSessionNames(dir)).toEqual({
        names: { 'sid-1': 'garden-7a' },
        skipped: 0,
      })
    })
  })

  it('skips a malformed registry file and still resolves the valid ones', async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, '1234.json'), '{not json')
      writeFileSync(
        join(dir, '5678.json'),
        JSON.stringify({ pid: 5678, sessionId: 'sid-2', name: 'garden-9c' }),
      )
      expect(await readClaudeSessionNames(dir)).toEqual({
        names: { 'sid-2': 'garden-9c' },
        skipped: 1,
      })
    })
  })

  it('counts a well-formed JSON file missing sessionId or name as skipped', async () => {
    await withTempDir(async (dir) => {
      // Unlike unparseable JSON, this file parses fine — it just isn't shaped like a
      // registry entry, a structurally different rejection path through isRegistryEntry.
      writeFileSync(join(dir, '1234.json'), JSON.stringify({ pid: 1234, sessionId: 'sid-1' }))
      expect(await readClaudeSessionNames(dir)).toEqual({ names: {}, skipped: 1 })
    })
  })

  it('drops the name for a sessionId that two registry files both claim', async () => {
    await withTempDir(async (dir) => {
      // A lingering dead-process file and a fresh resume can both name the same sessionId
      // before cleanup removes the old one — which one is "current" isn't decidable from the
      // registry alone, so neither name is trusted.
      writeFileSync(
        join(dir, '1111.json'),
        JSON.stringify({ pid: 1111, sessionId: 'sid-3', name: 'garden-old' }),
      )
      writeFileSync(
        join(dir, '2222.json'),
        JSON.stringify({ pid: 2222, sessionId: 'sid-3', name: 'garden-new' }),
      )
      expect(await readClaudeSessionNames(dir)).toEqual({ names: {}, skipped: 0 })
    })
  })
})

describe('readLiveClaudeSessions', () => {
  const register = (dir: string, pid: number, entry: Record<string, unknown>) =>
    writeFileSync(
      join(dir, `${String(pid)}.json`),
      JSON.stringify({ pid, sessionId: `sid-${String(pid)}`, ...entry }),
    )

  it('reads the tmux session, process path and messaging socket of a running process', async () => {
    await withTempDir(async (dir) => {
      const socket = join(dir, 'messages.sock')
      const server = createServer()
      await new Promise<void>((resolve) => server.listen(socket, resolve))
      register(dir, process.pid, {
        name: 'Fix the login bug',
        cwd: '/repo',
        tmux: 'garden-3:@32.%32',
        messagingSocketPath: socket,
      })
      try {
        const [session, ...rest] = await readLiveClaudeSessions(dir)
        expect(rest).toEqual([])
        expect(session).toMatchObject({
          name: 'Fix the login bug',
          cwd: '/repo',
          tmuxName: 'garden-3',
          reachable: true,
        })
        expect(session?.processPath.slice(0, 2)).toEqual([process.pid, process.ppid])
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    })
  })

  it('reports a process with no messaging socket as unreachable', async () => {
    await withTempDir(async (dir) => {
      register(dir, process.pid, { name: 'a', messagingSocketPath: join(dir, 'missing.sock') })
      expect(await readLiveClaudeSessions(dir)).toMatchObject([{ name: 'a', reachable: false }])
    })
  })

  it('leaves out an entry whose process has exited', async () => {
    await withTempDir(async (dir) => {
      register(dir, spawnSync('true').pid, { name: 'gone' })
      expect(await readLiveClaudeSessions(dir)).toEqual([])
    })
  })
})
