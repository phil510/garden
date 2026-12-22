import { fakeClaudeHarness } from './support/claudeHarness.js'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { aHookEvent } from '../../packages/server/src/adapters/claude/hooks.fixture.js'
import { describe, expect, it } from 'vitest'
import { updateWatches } from '../../packages/server/src/app/watches.js'
import { createProjection, type Projection } from '../../packages/server/src/app/projection.js'
import { claudeSettings } from '../../packages/server/src/adapters/claude/index.js'
import { createServer as createGardenServer } from '../../packages/server/src/http/server.js'
import { fakeStore } from './support/fakeStore.js'
import { noPipes } from './support/noPipes.js'
import { noRootWatches } from './support/noRootWatches.js'
import { noReviewDismisser, noReviews } from './support/noReviews.js'

function hookCommand(): string {
  const command = claudeSettings().hooks.SessionStart?.[0]?.hooks[0]?.command
  if (command === undefined) throw new Error('no SessionStart hook command')
  return command
}

function runHook(
  payload: string,
  port: number,
  env: Record<string, string | undefined> = {},
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', hookCommand()], {
      env: { ...process.env, GARDEN_PORT: String(port), ...env },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    child.on('error', reject)
    child.on('close', resolve)
    child.stdin.end(payload)
  })
}

describe('the generated hook command', () => {
  it('POSTs its stdin payload verbatim to /hooks on the port in GARDEN_PORT', async () => {
    const seen: { path: string | undefined; body: string } = { path: undefined, body: '' }
    const server = createServer((req, res) => {
      seen.path = req.url
      req.on('data', (chunk: Buffer) => (seen.body += chunk.toString('utf8')))
      req.on('end', () => res.writeHead(204).end())
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'abc' })
      expect(await runHook(payload, port)).toBe(0)
      expect(seen.path).toBe('/hooks')
      expect(JSON.parse(seen.body)).toEqual({
        hook_event_name: 'SessionStart',
        session_id: 'abc',
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('sends GARDEN_SESSION_ID as the X-Garden-Session header, and no header when it is unset', async () => {
    const seen: (string | string[] | undefined)[] = []
    const server = createServer((req, res) => {
      seen.push(req.headers['x-garden-session'])
      req.resume()
      req.on('end', () => res.writeHead(204).end())
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      await runHook('{}', port, { GARDEN_SESSION_ID: 'garden-1' })
      await runHook('{}', port, { GARDEN_SESSION_ID: undefined })
      expect(seen).toEqual(['garden-1', undefined])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('exits zero when the connection is refused, so the hook never blocks the tool call', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    // curl exits 7 on a refused connection; `|| true` is what turns that into zero,
    // and a non-zero PreToolUse hook would block the tool call.
    expect(await runHook('{}', port)).toBe(0)
  })

  it('gives up on a server that accepts but never answers', async () => {
    const sockets: Socket[] = []
    const server = createServer(() => {
      // Deliberately never responds: only --max-time ends this request.
    })
    server.on('connection', (socket) => sockets.push(socket))
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const started = Date.now()
      expect(await runHook('{}', port)).toBe(0)
      // --max-time 1 plus process startup; without the flag curl would hang forever.
      expect(Date.now() - started).toBeLessThan(3_000)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

function realServer(projection: Projection) {
  return createGardenServer({
    liveTranscripts: { track: () => undefined },
    projection,
    pipes: noPipes,
    rootWatches: noRootWatches,
    reviews: noReviews,
    reviewDismisser: noReviewDismisser,
    tmux: {
      listPanes: () => Promise.reject(new Error('not used by this test')),
      newSession: () => Promise.reject(new Error('not used by this test')),
      respawnPane: () => Promise.reject(new Error('not used by this test')),
      killSession: () => Promise.reject(new Error('not used by this test')),
    },
    configPort: {
      read: () => {
        throw new Error('not used by this test')
      },
      write: () => {
        throw new Error('not used by this test')
      },
    },
    git: {
      repoRoot: () => Promise.reject(new Error('not used by this test')),
      isBareRepository: () => Promise.reject(new Error('not used by this test')),
      status: () => Promise.reject(new Error('not used by this test')),
      workTreePrefix: () => Promise.reject(new Error('not used by this test')),
      remoteUrl: () => Promise.reject(new Error('not used by this test')),
    },
    attach: {
      attach: () => {
        throw new Error('not used by this test')
      },
    },
    repos: {
      list: () => Promise.resolve([]),
      resolveRoot: () => Promise.reject(new Error('not used by this test')),
    },
    serverPort: 4310,
    harnessName: 'claude' as const,
    deadSessionCap: 10,
    roots: [],
    configPath: '/app/config.json',
    harness: fakeClaudeHarness('/home/.garden/claude-settings.json', () => ['claude']),
  })
}

describe('a real Claude Code hook command against the real /hooks route', () => {
  it('reaches the endpoint and is folded into that session', async () => {
    const projection = createProjection(fakeStore())
    const app = realServer(projection)
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const { port } = app.server.address() as AddressInfo
      const payload = aHookEvent({
        session_id: 'sid-real-hook',
        cwd: '/Users/dev/real-repo',
        hook_event_name: 'SessionStart',
      })

      const env = { GARDEN_SESSION_ID: undefined }
      expect(await runHook(JSON.stringify(payload), port, env)).toBe(0)

      const session = projection.sessions().find((s) => s.id === 'sid-real-hook')
      expect(session?.cwd).toBe('/Users/dev/real-repo')
    } finally {
      await app.close()
    }
  })

  it("ends the garden session's watches and keeps its row on a /clear whose payload carries a new Claude id", async () => {
    const projection = createProjection(fakeStore())
    projection.dispatch({ type: 'session-registered', id: 'garden-1', tmuxName: 'g', cwd: '/w' })
    updateWatches(
      { projection },
      () => [
        {
          id: 'w1',
          sessionId: 'garden-1',
          repo: 'acme/widgets',
          pr: 7,
          kinds: ['review'],
          createdAt: Date.now(),
          cursor: null,
          pendingDigest: null,
          status: 'active',
        },
      ],
      Date.now(),
    )
    const app = realServer(projection)
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const { port } = app.server.address() as AddressInfo
      const payload = aHookEvent({
        session_id: 'claude-after-clear',
        hook_event_name: 'SessionStart',
        source: 'clear',
      })

      const env = { GARDEN_SESSION_ID: 'garden-1' }
      const ended = aHookEvent({ session_id: 'garden-1', hook_event_name: 'SessionEnd' })

      expect(await runHook(JSON.stringify(ended), port, env)).toBe(0)
      expect(await runHook(JSON.stringify(payload), port, env)).toBe(0)

      expect(projection.overlay().watches).toEqual([])
      const ids = projection.sessions().map((s) => s.id)
      expect(ids).toEqual(['garden-1'])
    } finally {
      await app.close()
    }
  })
})
