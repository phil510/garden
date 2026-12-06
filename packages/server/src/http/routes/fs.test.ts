import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createProjection } from '../../app/projection.js'
import { memoryOverlay } from '../../app/reviews.fixture.js'
import { createApp } from '../server.js'
import { fsRoutes } from './fs.js'

function buildApp() {
  const { overlay } = memoryOverlay()
  const app = createApp()
  app.register((instance) =>
    fsRoutes(instance, {
      projection: createProjection({ read: overlay, write: () => undefined }),
      git: {
        status: () => Promise.resolve([]),
        workTreePrefix: () => Promise.resolve(''),
      },
      repos: { resolveRoot: () => Promise.reject(new Error('no listed roots')) },
    }),
  )
  return app
}

describe('GET /fs/absolute-file', () => {
  let dir: string
  let app: ReturnType<typeof buildApp>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'garden-absolute-file-'))
    app = buildApp()
  })

  afterEach(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function preview(path: string, host = '127.0.0.1:4310') {
    return app.inject({
      method: 'GET',
      url: '/fs/absolute-file',
      query: { path },
      headers: { host },
    })
  }

  it('previews an absolute file without a listed project or session', async () => {
    const path = join(dir, 'file with spaces.txt')
    writeFileSync(path, 'hello')

    const response = await preview(path)

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ path, kind: 'text', text: 'hello', truncated: false })
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['cross-origin-resource-policy']).toBe('same-origin')
  })

  it('rejects requests with a non-loopback Host before previewing the path', async () => {
    const response = await preview(join(dir, 'missing.txt'), '127.0.0.1.example.test:4310')

    expect(response.statusCode).toBe(403)
  })

  it('rejects relative paths', async () => {
    const response = await preview('file.txt', 'localhost:4310')

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'a valid absolute path is required' })
  })

  it('rejects directories', async () => {
    const response = await preview(dir)

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: `not a file: ${dir}` })
  })

  it('reports missing files', async () => {
    const path = join(dir, 'missing.txt')
    const response = await preview(path)

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: `no such path: ${path}` })
  })
})
