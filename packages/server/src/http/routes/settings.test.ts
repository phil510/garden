import { fakeHarness } from '../../app/harness.fixture.js'
import { createReviewStore } from '../../app/reviews.js'
import { memoryOverlay } from '../../app/reviews.fixture.js'
import { describe, expect, it } from 'vitest'
import type { Projection } from '../../app/projection.js'
import type { ConfigPort } from '../../app/ports.js'
import { ConfigWriteRefusedError } from '../../app/ports.js'
import { DEFAULT_CONFIG_FILE } from '../../config.js'
import type { ServerDeps } from '../server.js'
import { createServer } from '../server.js'

function fakeProjection(): Projection {
  return {
    sessions: () => [],
    uiState: () => {
      throw new Error('not used by this test')
    },
    dispatch: () => undefined,
    updateUiState: () => {
      throw new Error('not used by this test')
    },
    retainSession: () => () => undefined,
    subscribe: () => () => undefined,
    subscribeUiState: () => () => undefined,
    overlay: () => {
      throw new Error('not used by this test')
    },
    updateOverlay: () => {
      throw new Error('not used by this test')
    },
    subscribeOverlay: () => () => undefined,
    placementOf: () => {
      throw new Error('not used by this test')
    },
  }
}

function fakeConfigPort(overrides: Partial<ConfigPort> = {}): ConfigPort {
  return {
    read: () => ({ ...DEFAULT_CONFIG_FILE, claudeCommand: 'claude' }),
    write: () => {
      throw new Error('not used by this test')
    },
    ...overrides,
  }
}

function fakeDeps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    projection: fakeProjection(),
    liveTranscripts: { track: () => undefined },
    pipes: {
      connect: () => ({ ack: () => undefined, close: () => undefined }),
      sweep: () => undefined,
      replay: () => undefined,
    },
    rootWatches: { connect: () => ({ watch: () => Promise.resolve(), close: () => undefined }) },
    reviews: createReviewStore({ overlay: memoryOverlay() }),
    reviewDismisser: { dismiss: () => Promise.reject(new Error('not used by this test')) },
    tmux: {
      listPanes: () => Promise.reject(new Error('not used by this test')),
      newSession: () => Promise.reject(new Error('not used by this test')),
      respawnPane: () => Promise.reject(new Error('not used by this test')),
      killSession: () => Promise.reject(new Error('not used by this test')),
    },
    configPort: fakeConfigPort(),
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
    deadSessionCap: 25,
    roots: ['/work'],
    configPath: '/app/config.json',
    ...overrides,
    harness: fakeHarness(),
  }
}

describe('GET /settings', () => {
  it('is mounted and answers 200 with the injected settings, including the live claudeCommand', async () => {
    const app = createServer(
      fakeDeps({
        configPort: fakeConfigPort({
          read: () => ({ ...DEFAULT_CONFIG_FILE, claudeCommand: 'ec bedrock launch claude --' }),
        }),
      }),
    )
    try {
      const response = await app.inject({ method: 'GET', url: '/settings' })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        harness: 'claude',
        codexCommand: 'codex',
        deadSessionCap: 25,
        roots: ['/work'],
        configPath: '/app/config.json',
        claudeCommand: 'ec bedrock launch claude --',
        reviewPrompt: '',
        ignoreAuthors: [],
        quietWindowMinutes: 3,
        pollIntervalMinutes: 5,
        manageCompaction: true,
      })
    } finally {
      await app.close()
    }
  })
})

describe('PUT /settings', () => {
  it('answers 400 on a body without a string claudeCommand', async () => {
    const app = createServer(fakeDeps())
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings',
        payload: { claudeCommand: 42 },
      })
      expect(response.statusCode).toBe(400)
    } finally {
      await app.close()
    }
  })

  it.each([{}, { unknownKey: 1 }, { quietWindowMinutes: -1 }, { ignoreAuthors: [1] }])(
    'answers 400 on %j without writing',
    async (payload) => {
      const written: unknown[] = []
      const app = createServer(
        fakeDeps({
          configPort: fakeConfigPort({
            write: (patch) => {
              written.push(patch)
            },
          }),
        }),
      )
      try {
        const response = await app.inject({ method: 'PUT', url: '/settings', payload })
        expect(response.statusCode).toBe(400)
        expect(written).toHaveLength(0)
      } finally {
        await app.close()
      }
    },
  )

  it('answers 200 for a subset of keys that omits claudeCommand', async () => {
    const written: unknown[] = []
    const app = createServer(
      fakeDeps({
        configPort: fakeConfigPort({
          write: (patch) => {
            written.push(patch)
          },
        }),
      }),
    )
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings',
        payload: { pollIntervalMinutes: 10 },
      })
      expect(response.statusCode).toBe(200)
      expect(written).toEqual([{ pollIntervalMinutes: 10 }])
    } finally {
      await app.close()
    }
  })

  it('answers 400, not 500, on a blank claudeCommand', async () => {
    const app = createServer(fakeDeps())
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings',
        payload: { claudeCommand: '   ' },
      })
      expect(response.statusCode).toBe(400)
    } finally {
      await app.close()
    }
  })

  it('answers 200 and writes the patch through the config port on success', async () => {
    const written: unknown[] = []
    const app = createServer(
      fakeDeps({
        configPort: fakeConfigPort({
          write: (patch) => {
            written.push(patch)
          },
        }),
      }),
    )
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings',
        payload: { claudeCommand: 'tsx scripts/fake-claude.ts' },
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ ok: true })
      expect(written).toEqual([{ claudeCommand: 'tsx scripts/fake-claude.ts' }])
    } finally {
      await app.close()
    }
  })

  it('answers 409 when the config port refuses the write', async () => {
    const app = createServer(
      fakeDeps({
        configPort: fakeConfigPort({
          write: () => {
            throw new ConfigWriteRefusedError('existing file is invalid')
          },
        }),
      }),
    )
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings',
        payload: { claudeCommand: 'claude' },
      })

      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ error: 'existing file is invalid' })
    } finally {
      await app.close()
    }
  })
})

it('serves the active Codex harness and accepts its saved launch command', async () => {
  let file = { ...DEFAULT_CONFIG_FILE, codexCommand: 'saved-codex' }
  const app = createServer(
    fakeDeps({
      harnessName: 'codex',
      configPort: fakeConfigPort({
        read: () => file,
        write: (patch) => {
          file = { ...file, ...patch }
        },
      }),
    }),
  )
  try {
    const before = await app.inject({ method: 'GET', url: '/settings' })
    expect(before.json()).toMatchObject({ harness: 'codex', codexCommand: 'saved-codex' })
    const saved = await app.inject({
      method: 'PUT',
      url: '/settings',
      payload: { codexCommand: 'updated-codex' },
    })
    expect(saved.statusCode).toBe(200)
    const after = await app.inject({ method: 'GET', url: '/settings' })
    expect(after.json()).toMatchObject({ codexCommand: 'updated-codex', claudeCommand: 'claude' })
  } finally {
    await app.close()
  }
})
