import { PANE_CLOSE_CODES } from '@garden/shared'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { getFile } from '../api/client.js'
import { connectPaneSocket, type PaneSize } from '../api/paneSocket.js'
import { displayPath, openFailureMessage } from '../features/filetree/pathLineErrors.js'
import { resolvePathLineTarget } from '../features/filetree/projectPaths.js'
import { refreshRepoList } from '../features/sidebar/repoListCache.js'
import { screenshotSessionId } from '../screenshotSession.js'
import { useLocalStore } from '../state/localStore.js'
import { useAttachStatusStore } from '../state/attachStatusStore.js'
import { useSessionStore } from '../state/sessionStore.js'
import { useSettingsStore } from '../state/settingsStore.js'
import { useToastStore } from '../state/toastStore.js'
import { findMarkdownLinks } from './markdownLinks.js'
import { findPathLineLinks } from './pathLineLinks.js'
import { resolvePaneKeydown } from './paneKeydown.js'
import { shouldReusePane } from './paneReuse.js'
import { createTerminalLinkMouse } from './terminalLinkMouse.js'
import { terminalTheme } from './theme.js'
import { unicodeV11Provider } from './unicodeWidth.js'

interface PaneHandle {
  /** The event-socket connection this pane's attach belongs to. The server tracks pane attaches
   *  independently of that socket, so this is a deliberately conservative policy: a pane from an
   *  earlier epoch is treated as scrap and rebuilt rather than trusted. */
  readonly epoch: number
  /** Moves the terminal's already-open DOM element into `container`, a no-op if it is already
   *  there, then fits it to that container and tracks its size from then on. */
  mount(container: HTMLElement): void
  /** Ends the pane socket and disposes the terminal. A pane survives a React remount, but never
   *  the loss of its panel or of its session's liveness. */
  dispose(): void
}

/** The one escape hatch (docs/architecture.md §5.1): xterm instances and their pane sockets
 *  outlive React's tree, keyed by session id, so a preset switch or maximise never remounts
 *  one and drops its socket. */
const panes = new Map<string, PaneHandle>()

const FALLBACK_SIZE: PaneSize = { cols: 80, rows: 24 }

function readCssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/** Whether the container has been laid out at all, read the way the fit addon reads it. */
function hasSize(element: HTMLElement): boolean {
  const style = getComputedStyle(element)
  return parseFloat(style.width) > 0 && parseFloat(style.height) > 0
}

/** Opens a clicked file path in its project or as a transient preview. */
async function openPathLine(sessionId: string, path: string, line: number | null): Promise<void> {
  const cwd = useSessionStore.getState().sessions[sessionId]?.cwd
  const { showToast } = useToastStore.getState()
  if (cwd === undefined && !path.startsWith('/')) {
    showToast(`Can't open ${path}: session directory unknown`, 'error')
    return
  }
  const target = resolvePathLineTarget((await refreshRepoList()) ?? [], cwd, sessionId, path, line)
  if (target === null) {
    showToast(`${displayPath(cwd, path)} isn't in any known project`, 'error')
    return
  }
  const store = useLocalStore.getState()
  if (target.kind === 'absolute') {
    store.requestOpenFile({ kind: 'absolute' }, target.path, target.line)
    return
  }
  if (target.kind === 'session') {
    store.requestOpenFile({ kind: 'session', sessionId }, target.path, target.line)
    return
  }
  // Probe first: committing the root and open file before the load would leave the panel on a
  // file that doesn't exist when a false-positive match is clicked.
  try {
    await getFile({ root: target.root }, target.path)
  } catch (error) {
    const message = openFailureMessage(error, displayPath(cwd, path))
    if (message !== null) {
      if (path.startsWith('/')) {
        // An explicit absolute link can also name a repository symlink to a file outside it.
        store.requestOpenFile({ kind: 'absolute' }, path, line)
        return
      }
      showToast(message, 'error')
      return
    }
  }
  store.setPanelRoot(target.root)
  store.setOpenFile(target.root, target.path)
  store.setPanelTab(target.root, 'editor')
  store.requestOpenFile({ kind: 'root', root: target.root }, target.path, target.line)
}

/** xterm decodes tmux's mouse-tracking escape sequences on its own once tmux's `mouse on`
 *  requests them, and forwards the resulting reports back through the same `onData` stream a
 *  keypress would use — there is nothing beyond a normally-configured terminal to wire up for
 *  CC's wheel scrolling to work. */
function createPane(sessionId: string, container: HTMLElement, epoch: number): PaneHandle {
  const linkMouse = createTerminalLinkMouse(
    (data) => socket.write(data),
    () => useSettingsStore.getState().harness === 'codex',
  )
  // `unicode` is one of xterm.js's proposed (non-stable) APIs, gated behind allowProposedApi —
  // without it, terminal.unicode throws at runtime instead of at the type level.
  const terminal = new Terminal({
    fontSize: 13,
    theme: terminalTheme(readCssVar),
    allowProposedApi: true,
    // xterm's own OSC 8 link provider requires a scheme-qualified `http:`/`https:` URL and
    // silently drops anything else — including a schemeless one like `www.here.com` — before a
    // `linkHandler` ever sees it. `allowNonHttpProtocols: true` is the only way to bypass that
    // gate, which hands `activate` every OSC 8 URI unfiltered (`javascript:`, `data:`, ...); it
    // is `allowNonHttpProtocols` in name only, since `openExternalLink` re-applies an http(s)-only
    // allowlist itself after normalizing a schemeless URI to `https://`.
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: linkMouse.activate,
      hover: linkMouse.hover,
      leave: linkMouse.leave,
    },
  })
  // xterm.js defaults to its bundled UnicodeV6 table, which tmux's own wide-char width table has
  // moved past — this keeps a partial redraw from stranding characters at a width tmux disagrees
  // with.
  terminal.unicode.register(unicodeV11Provider)
  terminal.unicode.activeVersion = unicodeV11Provider.version
  const fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  terminal.open(container)
  const mouseListeners = new AbortController()
  const mouseCapture = { capture: true, signal: mouseListeners.signal }
  terminal.element?.addEventListener('mousedown', linkMouse.startGesture, mouseCapture)
  container.ownerDocument.addEventListener('mouseup', linkMouse.finishGesture, mouseCapture)

  // xterm's Linkifier resolves overlapping link matches by registration order, first registered
  // wins. Three providers are registered below, in this order: markdown-link, file path, then
  // WebLinksAddon. A markdown link's label text can itself look like a path:line reference or a
  // bare URL (e.g. `[src/foo.ts:42](https://example.com)`), so markdown-link goes first — it's
  // the only ordering where clicking the label always opens the parenthesized url rather than
  // being shadowed by a more generic matcher over the same buffer columns. The file-path provider
  // (`path:line` or a bare path) goes next, still ahead of WebLinksAddon, so a path:line link
  // (e.g. inside a dev-server URL like `http://localhost:5173/src/App.tsx:120`) keeps opening in
  // garden's own editor instead of being shadowed by the addon's plain URL match over the same
  // buffer columns. A bare path that is merely the tail of a URL is excluded by the matcher
  // itself, not by ordering.
  terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1)
      if (line === undefined) {
        callback(undefined)
        return
      }
      const text = line.translateToString(true)
      const links = findMarkdownLinks(text).map((link) => ({
        text: text.slice(link.index, link.index + link.length),
        range: {
          start: { x: link.index + 1, y: bufferLineNumber },
          end: { x: link.index + link.length + 1, y: bufferLineNumber },
        },
        activate: (event: MouseEvent) => linkMouse.activate(event, link.url),
        hover: (event: MouseEvent) => linkMouse.hover(event, link.url),
        leave: linkMouse.leave,
      }))
      callback(links.length > 0 ? links : undefined)
    },
  })

  terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1)
      if (line === undefined) {
        callback(undefined)
        return
      }
      const text = line.translateToString(true)
      const links = findPathLineLinks(text, line.isWrapped).map((link) => ({
        text: text.slice(link.index, link.index + link.length),
        range: {
          start: { x: link.index + 1, y: bufferLineNumber },
          end: { x: link.index + link.length + 1, y: bufferLineNumber },
        },
        activate: () => {
          void openPathLine(sessionId, link.path, link.line)
        },
      }))
      callback(links.length > 0 ? links : undefined)
    },
  })

  // WebLinksAddon's default handler opens a blank window and clears its `opener` by hand, which
  // isolates the new tab but sends a Referer header naming this page. `openExternalLink` uses an
  // explicit `noopener,noreferrer` instead, so this custom handler brings plain-URL links up to
  // the same isolation — and the same allowlist — OSC 8 links get above.
  terminal.loadAddon(
    new WebLinksAddon(linkMouse.activate, { hover: linkMouse.hover, leave: linkMouse.leave }),
  )

  // `proposeDimensions` reports "no size to fit to" in two ways for a pane that is hidden or not
  // laid out yet: NaN, or its own clamped minimum. Either would size the pty to garbage, so
  // neither counts as a proposal.
  function proposeSize(): PaneSize | undefined {
    const host = terminal.element?.parentElement
    if (host === null || host === undefined || !hasSize(host)) return undefined
    const dims = fitAddon.proposeDimensions()
    if (dims === undefined || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
      return undefined
    }
    return dims
  }

  const initialSize = proposeSize() ?? FALLBACK_SIZE
  terminal.resize(initialSize.cols, initialSize.rows)

  let disposed = false
  let resizeObserver: ResizeObserver | undefined
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    resizeObserver?.disconnect()
    mouseListeners.abort()
    linkMouse.dispose()
    panes.delete(sessionId)
    useAttachStatusStore.getState().clearStatus(sessionId)
    socket.close()
    terminal.dispose()
  }

  let awaitingScreenshotOutput = sessionId === screenshotSessionId
  const socket = connectPaneSocket(sessionId, initialSize, {
    onData: (chunk) => {
      if (!awaitingScreenshotOutput || chunk === '') {
        terminal.write(chunk)
        return
      }
      awaitingScreenshotOutput = false
      // xterm parses writes asynchronously. Give its renderer a frame after parsing.
      terminal.write(chunk, () => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (!disposed) terminal.element?.setAttribute('data-screenshot-ready', '')
          })
        })
      })
    },
    onAttachRetry: (retrying) => {
      const { setStatus, clearStatus } = useAttachStatusStore.getState()
      if (retrying) setStatus(sessionId, 'retrying')
      else clearStatus(sessionId)
    },
    onClose: (code) => {
      dispose()
      const { setStatus } = useAttachStatusStore.getState()
      if (code === PANE_CLOSE_CODES.ALREADY_ATTACHED) setStatus(sessionId, 'already-attached')
      if (code === PANE_CLOSE_CODES.ATTACH_FAILED) setStatus(sessionId, 'failed')
    },
  })
  terminal.onData(linkMouse.input)

  // Shift+Enter inserts a newline into the pane instead of submitting. xterm has no key binding
  // for this itself, so it is intercepted before xterm's own handling — which every other key,
  // including plain and ctrl/alt/meta Enter, still reaches unchanged. The keyup/keypress that
  // follow the same keydown are suppressed too (never written again) rather than left to
  // xterm's default handling, since a canceled keydown doesn't stop every browser from still
  // firing keypress.
  terminal.attachCustomKeyEventHandler((event) => {
    const disposition = resolvePaneKeydown(event)
    if (disposition === 'default') return true
    if (disposition === 'literal-newline') {
      event.preventDefault()
      linkMouse.input('\n')
    }
    return false
  })

  function fit(): void {
    const dims = proposeSize()
    if (dims === undefined) return
    terminal.resize(dims.cols, dims.rows)
    socket.resize(dims)
  }

  return {
    epoch,
    mount(nextContainer) {
      if (terminal.element !== undefined && terminal.element.parentElement !== nextContainer) {
        nextContainer.appendChild(terminal.element)
      }
      resizeObserver?.disconnect()
      resizeObserver = new ResizeObserver(fit)
      resizeObserver.observe(nextContainer)
      fit()
    },
    dispose,
  }
}

/** Puts the session's pane in `container`, fitted to it and tracking its size. A session already
 *  in the registry is never attached a second time — the server refuses a second concurrent
 *  attach per session, so moving the existing terminal and reusing its socket keeps this window
 *  from refusing itself. A pane held over from an earlier `epoch` has lost its socket,
 *  so it is replaced rather than reused. */
export function attachPane(sessionId: string, container: HTMLElement, epoch: number): void {
  const existing = panes.get(sessionId)
  if (existing !== undefined && shouldReusePane(existing.epoch, epoch)) {
    existing.mount(container)
    return
  }
  existing?.dispose()
  const handle = createPane(sessionId, container, epoch)
  panes.set(sessionId, handle)
  handle.mount(container)
}

/** Ends a session's pane socket and disposes its terminal, and forgets that its attach was
 *  refused so the next attach starts fresh. Safe to call on a session with no open pane. */
export function detachPane(sessionId: string): void {
  panes.get(sessionId)?.dispose()
  useAttachStatusStore.getState().clearStatus(sessionId)
}
