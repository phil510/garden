import { fakeHarness } from '../../app/harness.fixture.js'
import { createReviewStore } from '../../app/reviews.js'
import { memoryOverlay } from '../../app/reviews.fixture.js'
import { describe, expect, it } from 'vitest'
import type { Projection } from '../../app/projection.js'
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

function fakeDeps(): ServerDeps {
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
    roots: [],
    configPath: '/app/config.json',
    deadSessionCap: 10,
    harness: fakeHarness(),
  }
}

describe('GET /health', () => {
  it('is mounted and answers 200 with an ok status and its own pid', async () => {
    const app = createServer(fakeDeps())
    try {
      const response = await app.inject({ method: 'GET', url: '/health' })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ status: 'ok', pid: process.pid })
    } finally {
      await app.close()
    }
  })
})
