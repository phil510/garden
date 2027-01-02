import WebSocket from 'ws'
import type { CodexEndpoint } from './launcher.js'

/** The private backend can have internal threads too. Before SessionStart binds the
 * Garden session, discover a single loaded TUI thread without starting one ourselves. */
export function readPendingThread(endpoint: CodexEndpoint): Promise<string | null> {
  const socket = new WebSocket(`ws+unix://${endpoint.endpoint.slice('unix://'.length)}:/`)
  return new Promise((resolve) => {
    function finish(threadId: string | null) {
      clearTimeout(timeout)
      socket.terminate()
      resolve(threadId)
    }

    function request(id: number, method: string, params: unknown) {
      socket.send(JSON.stringify({ id, method, params }))
    }

    let candidate: string | undefined
    const timeout = setTimeout(() => finish(null), 1000)
    socket.on('error', () => finish(null))
    socket.on('close', () => finish(null))
    socket.on('open', () => {
      request(1, 'initialize', {
        clientInfo: { name: 'garden_pending_send', version: '0.0.0' },
        capabilities: { experimentalApi: true, requiredHumanApproval: false },
      })
    })
    socket.on('message', (data) => {
      let message: {
        id?: number
        method?: string
        error?: unknown
        result?: {
          data?: unknown
          nextCursor?: unknown
          thread?: {
            id?: string
            threadSource?: string
            ephemeral?: boolean
            status?: { type?: string }
          }
        }
      }
      try {
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data)
        message = JSON.parse(bytes.toString('utf8')) as typeof message
      } catch {
        finish(null)
        return
      }
      // Only handle responses to our reads. Native approval requests belong to the TUI.
      if (message == null || message.method !== undefined) return
      if (message.error !== undefined) {
        finish(null)
      } else if (message.id === 1) {
        socket.send(JSON.stringify({ method: 'initialized' }))
        request(2, 'thread/loaded/list', { limit: 2 })
      } else if (message.id === 2) {
        const { data, nextCursor } = message.result ?? {}
        if (
          !Array.isArray(data) ||
          data.length !== 1 ||
          nextCursor != null ||
          typeof data[0] !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data[0])
        ) {
          finish(null)
          return
        }
        candidate = data[0]
        request(3, 'thread/read', { threadId: candidate, includeTurns: false })
      } else if (message.id === 3) {
        const thread = message.result?.thread
        finish(
          candidate !== undefined &&
            thread?.id === candidate &&
            thread.threadSource === 'user' &&
            thread.ephemeral === false &&
            (thread.status?.type === 'idle' || thread.status?.type === 'active')
            ? candidate
            : null,
        )
      }
    })
  })
}
