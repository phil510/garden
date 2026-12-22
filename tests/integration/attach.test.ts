import { fakeClaudeHarness } from './support/claudeHarness.js'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { attachPty, type PtyTarget } from '../../packages/server/src/adapters/pty.js'
import { newSession, type TmuxTarget } from '../../packages/server/src/adapters/tmux.js'
import { createAttachRegistry } from '../../packages/server/src/app/attach.js'
import type { ConfigPort, GitPort, PtyPort } from '../../packages/server/src/app/ports.js'
import { createProjection } from '../../packages/server/src/app/projection.js'
import { createServer } from '../../packages/server/src/http/server.js'
import { fakeStore } from './support/fakeStore.js'
import { opened } from './support/socket.js'
import { tmuxPort } from './support/tmuxPort.js'
import { until } from './support/poll.js'
import { withTmuxServer } from './support/tmux-server.js'
import { noPipes } from './support/noPipes.js'
import { noRootWatches } from './support/noRootWatches.js'
import { noReviewDismisser, noReviews } from './support/noReviews.js'

const execFileAsync = promisify(execFile)
const COMMAND_TIMEOUT_MS = 5_000

async function runCommand(file: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    return stdout.trim()
  } catch (error) {
    if (error instanceof Error && 'killed' in error && error.killed) {
      throw new Error(`${file} ${args.join(' ')} timed out after ${COMMAND_TIMEOUT_MS}ms`, {
        cause: error,
      })
    }
    throw error
  }
}

function tmuxCommand(target: TmuxTarget, ...args: string[]): Promise<string> {
  return runCommand('tmux', ['-L', target.socket, '-f', target.confPath, ...args])
}

async function diagnosticOutput(probe: () => Promise<string>): Promise<string> {
  try {
    return (await probe()) || '(no output)'
  } catch (error) {
    return String(error)
  }
}

function ptyPort(target: PtyTarget): PtyPort {
  return {
    attach: (tmuxName, size, handlers) => attachPty(target, tmuxName, size, handlers),
  }
}

function unusedGitPort(): GitPort {
  return {
    repoRoot: () => Promise.reject(new Error('not used by this test')),
    isBareRepository: () => Promise.reject(new Error('not used by this test')),
    branch: () => Promise.reject(new Error('not used by this test')),
    remoteUrl: () => Promise.reject(new Error('not used by this test')),
    status: () => Promise.reject(new Error('not used by this test')),
    workTreePrefix: () => Promise.reject(new Error('not used by this test')),
  }
}

function unusedConfigPort(): ConfigPort {
  return {
    read: () => {
      throw new Error('not used by this test')
    },
    write: () => {
      throw new Error('not used by this test')
    },
  }
}

async function capturePane(target: TmuxTarget, name: string): Promise<string> {
  const { stdout } = await execFileAsync('tmux', [
    '-L',
    target.socket,
    '-f',
    target.confPath,
    'capture-pane',
    '-p',
    '-t',
    name,
  ])
  return stdout
}

async function paneSize(target: TmuxTarget, name: string): Promise<string> {
  const { stdout } = await execFileAsync('tmux', [
    '-L',
    target.socket,
    '-f',
    target.confPath,
    'display-message',
    '-p',
    '-t',
    name,
    '#{pane_width}x#{pane_height}',
  ])
  return stdout.trim()
}

/** One line per tmux client attached to `name`; a pty that outlived its socket shows up here. */
async function listClients(target: TmuxTarget, name: string): Promise<string> {
  const { stdout } = await execFileAsync('tmux', [
    '-L',
    target.socket,
    '-f',
    target.confPath,
    'list-clients',
    '-t',
    name,
  ])
  return stdout.trim()
}

function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
  })
}

describe('WS /attach/:id against a real tmux pane and a real pty', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('carries bytes both ways, resizes the real pane, and refuses a second attach', async () => {
    await withTmuxServer(async (target) => {
      const cwd = mkdtempSync(join(tmpdir(), 'garden-attach-'))
      dirs.push(cwd)
      const tmuxName = basename(cwd)
      const id = randomUUID()

      await newSession(target, { name: tmuxName, cwd, port: 4310, sessionId: id, command: ['sh'] })

      const projection = createProjection(fakeStore())
      projection.dispatch({ type: 'session-registered', id, tmuxName, cwd })

      const app = createServer({
        liveTranscripts: { track: () => undefined },
        pipes: noPipes,
        rootWatches: noRootWatches,
        reviews: noReviews,
        reviewDismisser: noReviewDismisser,
        tmux: tmuxPort(target),
        projection,
        serverPort: 4310,
        harnessName: 'claude' as const,
        deadSessionCap: 10,
        roots: [],
        configPath: '/app/config.json',
        git: unusedGitPort(),
        configPort: unusedConfigPort(),
        repos: {
          list: () => Promise.resolve([]),
          resolveRoot: () => Promise.reject(new Error('not used by this test')),
        },
        attach: createAttachRegistry({ pty: ptyPort(target), projection }),
        harness: fakeClaudeHarness('/nonexistent/claude-settings.json', () => ['claude']),
      })
      await app.listen({ port: 0, host: '127.0.0.1' })
      const { port } = app.server.address() as AddressInfo
      const url = (path: string) => `ws://127.0.0.1:${String(port)}${path}`

      let socket: WebSocket | undefined
      let second: WebSocket | undefined
      try {
        const marker = `garden-attach-${randomUUID().slice(0, 8)}`

        socket = new WebSocket(url(`/attach/${id}?cols=80&rows=24`))
        await opened(socket)

        const received: string[] = []
        socket.on('message', (data: Buffer) => received.push(data.toString('utf8')))

        socket.send(Buffer.from(`echo ${marker}\n`, 'utf8'))

        await until(
          'the shell output carrying the marker to arrive over the socket',
          () => Promise.resolve(received.join('')),
          (text) => text.includes(marker),
        )
        await until(
          'the marker to reach the real tmux pane',
          () => capturePane(target, tmuxName),
          (text) => text.includes(marker),
        )

        socket.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
        // tmux's attached client renders a one-line status bar out of its own terminal
        // rows, so a 120x40 client leaves a 120x39 window and pane.
        await until(
          'the real pane to report the resized dimensions',
          () => paneSize(target, tmuxName),
          (size) => size === '120x39',
        )

        second = new WebSocket(url(`/attach/${id}?cols=80&rows=24`))
        const refusal = await closed(second)
        expect(refusal.code).toBe(4009)

        await until(
          'one tmux client for the open pane socket',
          () => listClients(target, tmuxName),
          (clients) => clients.split('\n').filter(Boolean).length === 1,
        )
        socket.close()
        await until(
          'the pty to detach from tmux once its socket closes',
          () => listClients(target, tmuxName),
          (clients) => clients === '',
        )
      } finally {
        socket?.close()
        second?.close()
        await app.close()
      }
    })
  })

  it('closes with code 1000, not an unrecognised code, when the pty exits on its own', async () => {
    await withTmuxServer(async (target) => {
      const cwd = mkdtempSync(join(tmpdir(), 'garden-attach-'))
      dirs.push(cwd)
      const tmuxName = basename(cwd)
      const id = randomUUID()

      await newSession(target, { name: tmuxName, cwd, port: 4310, sessionId: id, command: ['sh'] })

      const projection = createProjection(fakeStore())
      projection.dispatch({ type: 'session-registered', id, tmuxName, cwd })

      const app = createServer({
        liveTranscripts: { track: () => undefined },
        pipes: noPipes,
        rootWatches: noRootWatches,
        reviews: noReviews,
        reviewDismisser: noReviewDismisser,
        tmux: tmuxPort(target),
        projection,
        serverPort: 4310,
        harnessName: 'claude' as const,
        deadSessionCap: 10,
        roots: [],
        configPath: '/app/config.json',
        git: unusedGitPort(),
        configPort: unusedConfigPort(),
        repos: {
          list: () => Promise.resolve([]),
          resolveRoot: () => Promise.reject(new Error('not used by this test')),
        },
        attach: createAttachRegistry({ pty: ptyPort(target), projection }),
        harness: fakeClaudeHarness('/nonexistent/claude-settings.json', () => ['claude']),
      })
      await app.listen({ port: 0, host: '127.0.0.1' })
      const { port } = app.server.address() as AddressInfo
      const url = (path: string) => `ws://127.0.0.1:${String(port)}${path}`

      let socket: WebSocket | undefined
      try {
        const paneSocket = new WebSocket(url(`/attach/${id}?cols=80&rows=24`))
        socket = paneSocket
        const progress: {
          killSessionCompleted: boolean
          close: Awaited<ReturnType<typeof closed>> | null
        } = { killSessionCompleted: false, close: null }
        void closed(paneSocket).then((exit) => {
          progress.close = exit
        })
        await opened(paneSocket)

        const clientPid = await until(
          'one tmux client for the attached pane socket',
          () => tmuxCommand(target, 'list-clients', '-t', tmuxName, '-F', '#{client_pid}'),
          (pids) => /^\d+$/.test(pids),
        )
        const panePid = await diagnosticOutput(() =>
          tmuxCommand(target, 'display-message', '-p', '-t', tmuxName, '#{pane_pid}'),
        )

        try {
          expect(paneSocket.readyState).toBe(WebSocket.OPEN)
          // remain-on-exit keeps a dead pane attachable after the shell exits.
          // Killing the session ends the attach pty's tmux client.
          await tmuxCommand(target, 'kill-session', '-t', tmuxName)
          progress.killSessionCompleted = true
          const result = await until(
            'the pane WebSocket to close after tmux kill-session',
            () => Promise.resolve({ ...progress, readyState: paneSocket.readyState }),
            ({ close }) => close !== null,
          )
          expect(result.close?.code).toBe(1000)
        } catch (error) {
          const state = { ...progress, readyState: paneSocket.readyState }
          const pids = [clientPid, panePid].filter((pid) => /^\d+$/.test(pid)).join(',')
          const [clients, sessions, processes] = await Promise.all([
            diagnosticOutput(() => tmuxCommand(target, 'list-clients')),
            diagnosticOutput(() => tmuxCommand(target, 'list-sessions')),
            diagnosticOutput(() => runCommand('ps', ['-p', pids, '-o', 'pid,ppid,stat,tty,comm'])),
          ])
          throw new Error(
            `PTY exit check failed on tmux socket ${target.socket}: ${String(error)}\n` +
              `Progress: ${JSON.stringify(state)}\n` +
              `tmux list-clients:\n${clients}\n` +
              `tmux list-sessions:\n${sessions}\n` +
              `ps for attach client PID ${clientPid} and pane PID ${panePid}:\n${processes}`,
            { cause: error },
          )
        }
      } finally {
        socket?.close()
        await app.close()
      }
    })
  })
})
