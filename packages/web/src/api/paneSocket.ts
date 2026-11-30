import { PANE_CLOSE_CODES, type PaneResizeMessage } from '@garden/shared'
import { connectReconnectingSocket, nextReconnectDelayMs, socketUrl } from './reconnectingSocket.js'

export interface PaneSize {
  cols: number
  rows: number
}

export interface PaneSocketHandlers {
  onData: (chunk: string) => void
  /** Whether the pane is waiting to retry an attach failure. */
  onAttachRetry?: (retrying: boolean) => void
  /** The pane socket has stopped reconnecting. */
  onClose: (code: number) => void
}

export interface PaneSocket {
  write(data: string): void
  resize(size: PaneSize): void
  close(): void
}

export type PaneCloseDisposition = 'reconnect' | 'dispose'

/** How many times a refused attach is retried before the pane gives up. */
const MAX_REFUSED_ATTACH_RETRIES = 2

// A 4009 can be our own previous socket detaching or another window holding the pane.
// Both 4009 and 4500 get a few chances to recover; unclassified transport closes keep retrying.
export function paneCloseDisposition(code: number, refusals: number): PaneCloseDisposition {
  switch (code) {
    case PANE_CLOSE_CODES.PTY_EXITED:
    case PANE_CLOSE_CODES.BAD_REQUEST:
    case PANE_CLOSE_CODES.SESSION_NOT_RUNNING:
    case PANE_CLOSE_CODES.SESSION_NOT_FOUND:
      return 'dispose'
    case PANE_CLOSE_CODES.ALREADY_ATTACHED:
    case PANE_CLOSE_CODES.ATTACH_FAILED:
      return refusals <= MAX_REFUSED_ATTACH_RETRIES ? 'reconnect' : 'dispose'
    default:
      return 'reconnect'
  }
}

function paneUrl(sessionId: string, size: PaneSize): string {
  return socketUrl(`/attach/${sessionId}?cols=${size.cols}&rows=${size.rows}`)
}

/** Opens `WS /attach/:id`. Bytes are binary frames both ways; resize is a JSON text frame.
 *  The initial size travels in the connect URL, so only a later resize needs the frame.
 *
 *  A close the server has not attributed to a settled state reconnects with backoff, at the
 *  size the pane is now rather than the size it was opened at. A refused attach is retried a
 *  bounded number of times; see `paneCloseDisposition`. */
export function connectPaneSocket(
  sessionId: string,
  size: PaneSize,
  handlers: PaneSocketHandlers,
): PaneSocket {
  // A key pressed while a handshake is still in flight would otherwise be lost.
  const pendingWrites: string[] = []
  let currentSize = size
  let alreadyAttachedRefusals = 0
  let failedAttaches = 0
  let retryingAttach = false

  function send(data: string): void {
    connection.current()?.send(new TextEncoder().encode(data))
  }

  const connection = connectReconnectingSocket({
    url: () => paneUrl(sessionId, currentSize),
    setup: (socket) => {
      socket.binaryType = 'arraybuffer'
      // Streaming mode carries a multi-byte character's leading bytes across frame boundaries;
      // a fresh decoder per message would emit U+FFFD for the half it can't yet decode.
      const decoder = new TextDecoder()

      socket.addEventListener('open', () => {
        if (retryingAttach) {
          retryingAttach = false
          handlers.onAttachRetry?.(false)
        }
        for (const data of pendingWrites.splice(0)) send(data)
      })
      socket.addEventListener('message', (event) => {
        failedAttaches = 0
        handlers.onData(decoder.decode(event.data as ArrayBuffer, { stream: true }))
      })
    },
    onClose: (code) => {
      const attachFailed = code === PANE_CLOSE_CODES.ATTACH_FAILED
      alreadyAttachedRefusals =
        code === PANE_CLOSE_CODES.ALREADY_ATTACHED ? alreadyAttachedRefusals + 1 : 0
      // The upgrade emits open before attach succeeds. Only pane output resets this budget.
      if (attachFailed) failedAttaches += 1
      const refusals = attachFailed ? failedAttaches : alreadyAttachedRefusals
      if (paneCloseDisposition(code, refusals) === 'dispose') {
        handlers.onClose(code)
        return 'stop'
      }
      if (!attachFailed) return 'reconnect'
      retryingAttach = true
      handlers.onAttachRetry?.(true)
      return nextReconnectDelayMs(failedAttaches - 1)
    },
  })

  return {
    write(data) {
      const socket = connection.current()
      if (socket?.readyState === WebSocket.OPEN) send(data)
      else if (socket?.readyState === WebSocket.CONNECTING) pendingWrites.push(data)
    },
    resize(nextSize) {
      currentSize = nextSize
      const socket = connection.current()
      if (socket?.readyState !== WebSocket.OPEN) return
      const message: PaneResizeMessage = {
        type: 'resize',
        cols: nextSize.cols,
        rows: nextSize.rows,
      }
      socket.send(JSON.stringify(message))
    },
    close: connection.close,
  }
}
