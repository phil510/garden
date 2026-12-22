// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { ILink, ILinkHandler, ILinkProvider } from '@xterm/xterm'
import type { PaneSize, PaneSocketHandlers } from '../api/paneSocket.js'
import { unicodeV11Provider } from './unicodeWidth.js'

// The registry is garden's one imperative escape hatch (docs/architecture.md §5.1): all it holds
// is the wiring between xterm, the fit addon, a ResizeObserver and a pane socket, and that wiring
// is what breaks. Standing each collaborator in for the real thing is what makes the wiring
// observable — the same reason `dockview-identity.test.ts` needs a DOM.

/** `createPane`'s one call site always registers and activates the same provider, so there is no
 *  mismatch for a fake to guard against — just a settable `activeVersion` to read back. */
class FakeUnicodeHandling {
  activeVersion = ''

  register(): void {}
}

class FakeBufferLine {
  constructor(
    private readonly text: string,
    readonly isWrapped = false,
  ) {}
  translateToString(trimRight = false, start?: number, end?: number): string {
    const text = this.text.slice(start, end)
    return trimRight ? text.trimEnd() : text
  }
  get length(): number {
    return this.text.length
  }
  getCell(column: number) {
    const char = this.text[column]
    if (char !== undefined) return { getChars: () => char, getWidth: () => 1 }
  }
}

class FakeTerminal {
  static instances: FakeTerminal[] = []
  element: HTMLElement | undefined
  readonly resizes: PaneSize[] = []
  disposed = false
  customKeyEventHandler: ((event: KeyboardEvent) => boolean) | undefined
  readonly unicode = new FakeUnicodeHandling()
  /** The providers registered via `registerLinkProvider`, in registration order, so a test can
   *  call `provideLinks` on one of them directly instead of only observing registration order. */
  readonly linkProviders: ILinkProvider[] = []
  readonly linkHandler: ILinkHandler | undefined
  private readonly bufferLines = new Map<number, FakeBufferLine>()
  readonly buffer = {
    active: {
      getLine: (n: number) => {
        // xterm can wrap an out-of-bounds lookup in a full circular buffer.
        const length = this.buffer.active.length
        if (length > 0) return this.bufferLines.get(n % length)
      },
      length: 0,
    },
  }

  constructor(options?: { linkHandler?: ILinkHandler }) {
    this.linkHandler = options?.linkHandler
    FakeTerminal.instances.push(this)
  }
  loadAddon(): void {}
  open(container: HTMLElement): void {
    this.element = document.createElement('div')
    container.appendChild(this.element)
  }
  registerLinkProvider(provider: ILinkProvider): void {
    this.linkProviders.push(provider)
  }
  /** Sets the text of a 0-based buffer row, as `provideLinks` (1-based line numbers) will read it
   *  back via `getLine(lineNumber - 1)`. */
  setLine(lineNumber0Based: number, text: string, isWrapped = false): void {
    this.bufferLines.set(lineNumber0Based, new FakeBufferLine(text, isWrapped))
    this.buffer.active.length = Math.max(this.buffer.active.length, lineNumber0Based + 1)
  }
  private dataHandler: ((data: string) => void) | undefined
  onData(handler: (data: string) => void): void {
    this.dataHandler = handler
  }
  emitData(data: string): void {
    this.dataHandler?.(data)
  }
  write(): void {}
  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
    this.customKeyEventHandler = handler
  }
  dispose(): void {
    this.disposed = true
  }
}

/** What the container's size is worth in cells. The registry never sees the container itself, so
 *  scripting this is how a test says "the pane got bigger". */
let proposed: PaneSize | undefined

class FakeFitAddon {
  proposeDimensions(): PaneSize | undefined {
    return proposed
  }
}

class FakeSocket {
  static instances: FakeSocket[] = []
  readonly resizes: PaneSize[] = []
  readonly writes: string[] = []
  closed = false

  constructor(
    readonly initialSize: PaneSize,
    readonly handlers: PaneSocketHandlers,
  ) {
    FakeSocket.instances.push(this)
  }
  write(data: string): void {
    this.writes.push(data)
  }
  resize(size: PaneSize): void {
    this.resizes.push(size)
  }
  close(): void {
    this.closed = true
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  observed: Element[] = []

  constructor(readonly callback: () => void) {
    FakeResizeObserver.instances.push(this)
  }
  observe(target: Element): void {
    this.observed.push(target)
  }
  unobserve(target: Element): void {
    this.observed = this.observed.filter((entry) => entry !== target)
  }
  disconnect(): void {
    this.observed = []
  }
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: FakeFitAddon }))
const pathLineMocks = vi.hoisted(() => ({
  repos: [] as { path: string }[],
  getFile: undefined as unknown as (...args: unknown[]) => Promise<unknown>,
}))
vi.mock('../features/sidebar/repoListCache.js', () => ({
  refreshRepoList: () => Promise.resolve(pathLineMocks.repos),
}))
vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  getFile: (...args: unknown[]) => pathLineMocks.getFile(...args),
}))
vi.mock('../api/paneSocket.js', () => ({
  connectPaneSocket: (_sessionId: string, size: PaneSize, handlers: PaneSocketHandlers) =>
    new FakeSocket(size, handlers),
}))

type Registry = typeof import('./registry.js')

/** A fresh module per test: the pane map is module state by design. */
async function loadRegistry(): Promise<Registry> {
  vi.resetModules()
  return import('./registry.js')
}

/** Containers only have a size in happy-dom if one is declared, which is what the fit guard
 *  reads — so an undeclared size is also the zero-size case. */
function aContainer(size?: { width: string; height: string }): HTMLElement {
  const container = document.createElement('div')
  if (size !== undefined) {
    container.style.width = size.width
    container.style.height = size.height
  }
  document.body.appendChild(container)
  return container
}

function lastTerminal(): FakeTerminal {
  const terminal = FakeTerminal.instances.at(-1)
  if (terminal === undefined) throw new Error('no terminal was created')
  return terminal
}

function lastSocket(): FakeSocket {
  const socket = FakeSocket.instances.at(-1)
  if (socket === undefined) throw new Error('no socket was opened')
  return socket
}

/** The markdown-link provider is always the first one `createPane` registers (see the
 *  registration-order test below), so index 0 is stable rather than a magic number. */
function markdownLinkProvider(terminal: FakeTerminal): ILinkProvider {
  const provider = terminal.linkProviders[0]
  if (provider === undefined) throw new Error('no link provider was registered')
  return provider
}

/** The path-line provider is always the second one `createPane` registers. */
function pathLineProvider(terminal: FakeTerminal): ILinkProvider {
  const provider = terminal.linkProviders[1]
  if (provider === undefined) throw new Error('no path-line provider was registered')
  return provider
}

/** `provideLinks` resolves its callback synchronously in this registry, so this just captures
 *  that callback's argument instead of needing to await anything. */
function provideLinks(provider: ILinkProvider, lineNumber: number): ILink[] | undefined {
  let result: ILink[] | undefined
  provider.provideLinks(lineNumber, (links) => {
    result = links
  })
  return result
}

/** Every observer the registry is currently holding open. */
function liveObservers(): FakeResizeObserver[] {
  return FakeResizeObserver.instances.filter((observer) => observer.observed.length > 0)
}

function resizeContainer(container: HTMLElement, size: PaneSize): void {
  proposed = size
  for (const observer of liveObservers()) {
    if (observer.observed.includes(container)) observer.callback()
  }
}

beforeEach(() => {
  FakeTerminal.instances = []
  FakeSocket.instances = []
  FakeResizeObserver.instances = []
  proposed = { cols: 100, rows: 30 }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('attachPane', () => {
  it('resizes the terminal and the pty when the pane container changes size', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)
    const terminal = lastTerminal()
    const socket = lastSocket()

    resizeContainer(container, { cols: 120, rows: 40 })

    expect(terminal.resizes.at(-1)).toEqual({ cols: 120, rows: 40 })
    expect(socket.resizes.at(-1)).toEqual({ cols: 120, rows: 40 })
  })

  it('observes the container it was given on the very first attach', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })

    attachPane('session-a', container, 0)

    expect(liveObservers().flatMap((observer) => observer.observed)).toEqual([container])
  })

  it('keeps the terminal and its socket when React remounts the pane into a new container', async () => {
    const { attachPane } = await loadRegistry()
    const first = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', first, 0)
    const terminal = lastTerminal()
    const socket = lastSocket()

    const second = aContainer({ width: '400px', height: '300px' })
    attachPane('session-a', second, 0)

    expect(FakeTerminal.instances).toHaveLength(1)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(terminal.element?.parentElement).toBe(second)
    expect(socket.closed).toBe(false)
  })

  it('tracks the new container after a remount and stops tracking the old one', async () => {
    const { attachPane } = await loadRegistry()
    const first = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', first, 0)
    const second = aContainer({ width: '400px', height: '300px' })
    attachPane('session-a', second, 0)
    const terminal = lastTerminal()

    resizeContainer(second, { cols: 60, rows: 20 })

    expect(terminal.resizes.at(-1)).toEqual({ cols: 60, rows: 20 })
    expect(liveObservers().flatMap((observer) => observer.observed)).toEqual([second])
  })

  it('replaces a pane held over from an earlier connection epoch', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)
    const stale = lastSocket()

    attachPane('session-a', container, 1)

    expect(stale.closed).toBe(true)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(lastSocket().closed).toBe(false)
  })

  it('opens the pty at the fallback size when the container has no size yet', async () => {
    const { attachPane } = await loadRegistry()
    proposed = { cols: Number.NaN, rows: Number.NaN }

    attachPane('session-a', aContainer(), 0)

    expect(lastSocket().initialSize).toEqual({ cols: 80, rows: 24 })
  })

  it('registers a custom key event handler on the terminal', async () => {
    const { attachPane } = await loadRegistry()

    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)

    expect(lastTerminal().customKeyEventHandler).toBeInstanceOf(Function)
  })

  it('activates the Unicode width provider that matches tmux', async () => {
    const { attachPane } = await loadRegistry()

    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)

    expect(lastTerminal().unicode.activeVersion).toBe(unicodeV11Provider.version)
  })

  it('asks the markdown provider before the path and URL providers', async () => {
    const { attachPane } = await loadRegistry()
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const terminal = lastTerminal()
    terminal.setLine(0, '[src/a.ts:42](https://example.com/)')

    expect(terminal.linkProviders.map((provider) => provideLinks(provider, 1)?.[0]?.text)).toEqual([
      'src/a.ts:42',
      'src/a.ts:42',
      'https://example.com/',
    ])
  })

  describe('path-line links', () => {
    beforeEach(() => {
      pathLineMocks.repos = []
      pathLineMocks.getFile = () => Promise.resolve({})
    })

    async function clickLink(
      lineText: string,
      cwd: string | null = '/work/repo',
    ): Promise<{
      text: string | undefined
      requestOpenFile: Mock
      toast: () => string | null
    }> {
      const { attachPane } = await loadRegistry()
      const { useLocalStore } = await import('../state/localStore.js')
      const { useSessionStore } = await import('../state/sessionStore.js')
      useSessionStore.setState({
        sessions: { 'session-a': { cwd: cwd ?? undefined } } as never,
      })
      const { useToastStore } = await import('../state/toastStore.js')
      const requestOpenFile = vi.fn()
      useLocalStore.setState({ requestOpenFile })
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, lineText)
      const links = provideLinks(pathLineProvider(terminal), 1)
      links?.[0]?.activate(new MouseEvent('click'), links[0].text)
      return {
        text: links?.[0]?.text,
        requestOpenFile,
        toast: () => useToastStore.getState().message,
      }
    }

    it('opens a bare path without a line', async () => {
      const { text, requestOpenFile } = await clickLink('edited src/foo.ts today')

      expect(text).toBe('src/foo.ts')
      await vi.waitFor(() =>
        expect(requestOpenFile).toHaveBeenCalledWith(
          { kind: 'session', sessionId: 'session-a' },
          'src/foo.ts',
          null,
        ),
      )
    })

    it('does not link a path-shaped fragment at the start of a wrapped row', async () => {
      const { attachPane } = await loadRegistry()
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, 'ers/profile.json', true)

      expect(provideLinks(pathLineProvider(terminal), 1)).toBeUndefined()
    })

    it('opens the full path and line from every segment of a soft wrap', async () => {
      const { attachPane } = await loadRegistry()
      const { useLocalStore } = await import('../state/localStore.js')
      const { useSessionStore } = await import('../state/sessionStore.js')
      useSessionStore.setState({ sessions: { 'session-a': { cwd: '/work/repo' } } as never })
      const requestOpenFile = vi.fn()
      useLocalStore.setState({ requestOpenFile })
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, 'a.ts src/fea')
      terminal.setLine(1, 'ture/deep/lo', true)
      terminal.setLine(2, 'ng.ts:42 end', true)
      terminal.setLine(3, 'next.ts')
      const provider = pathLineProvider(terminal)

      for (const row of [1, 2, 3]) {
        const links = provideLinks(provider, row)
        expect(links?.map((link) => link.text)).toEqual(
          row === 1 ? ['a.ts', 'src/feature/deep/long.ts:42'] : ['src/feature/deep/long.ts:42'],
        )
        const link = links?.at(-1)
        expect(link?.range).toEqual({ start: { x: 6, y: 1 }, end: { x: 8, y: 3 } })
        link?.activate(new MouseEvent('click'), link.text)
      }
      expect(provideLinks(provider, 4)?.map((link) => link.text)).toEqual(['next.ts'])
      await vi.waitFor(() => expect(requestOpenFile).toHaveBeenCalledTimes(3))
      expect(requestOpenFile.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [
          { kind: 'session', sessionId: 'session-a' },
          'src/feature/deep/long.ts',
          42,
        ]),
      )
    })

    it('opens a quoted absolute filename with spaces from every wrapped row', async () => {
      const { attachPane } = await loadRegistry()
      const { useLocalStore } = await import('../state/localStore.js')
      const requestOpenFile = vi.fn()
      useLocalStore.setState({ requestOpenFile })
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, '"/tmp/a long', true)
      terminal.setLine(1, ' path with é', true)
      terminal.setLine(2, ' notes.txt:8"', true)
      const provider = pathLineProvider(terminal)

      for (const row of [1, 2, 3]) {
        const link = provideLinks(provider, row)?.[0]
        expect(link?.text).toBe('/tmp/a long path with é notes.txt:8')
        link?.activate(new MouseEvent('click'), link.text)
      }

      await vi.waitFor(() => expect(requestOpenFile).toHaveBeenCalledTimes(3))
      expect(requestOpenFile.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [
          { kind: 'absolute' },
          '/tmp/a long path with é notes.txt',
          8,
        ]),
      )
    })

    it('keeps erased cells as separators before a wrapped row', async () => {
      const { attachPane } = await loadRegistry()
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, 'src/foo.ts  ')
      terminal.setLine(1, 'whatever', true)
      const provider = pathLineProvider(terminal)

      expect(provideLinks(provider, 1)?.map((link) => link.text)).toEqual(['src/foo.ts'])
      expect(provideLinks(provider, 2)).toBeUndefined()
    })

    it('stops at the end of a full buffer whose oldest row starts mid-wrap', async () => {
      const { attachPane } = await loadRegistry()
      attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
      const terminal = lastTerminal()
      terminal.setLine(0, 'cutoff/ ', true)
      terminal.setLine(1, 'README.md', true)
      const provider = pathLineProvider(terminal)

      expect(provideLinks(provider, 2)?.map((link) => link.text)).toEqual(['README.md'])
      expect(provideLinks(provider, 3)).toBeUndefined()
    })

    it('opens a session-target file with no toast', async () => {
      const { requestOpenFile, toast } = await clickLink('edited src/foo.ts today')

      await vi.waitFor(() => expect(requestOpenFile).toHaveBeenCalled())
      expect(toast()).toBeNull()
    })

    it('toasts that the session directory is unknown for a relative link without a cwd', async () => {
      const { requestOpenFile, toast } = await clickLink('see src/foo.ts now', null)

      await vi.waitFor(() =>
        expect(toast()).toBe("Can't open src/foo.ts: session directory unknown"),
      )
      expect(requestOpenFile).not.toHaveBeenCalled()
    })

    it('requests an outside-project absolute file even when the session cwd is unknown', async () => {
      const { requestOpenFile, toast } = await clickLink('wrote /tmp/x.ts:3', null)

      await vi.waitFor(() =>
        expect(requestOpenFile).toHaveBeenCalledWith({ kind: 'absolute' }, '/tmp/x.ts', 3),
      )
      expect(toast()).toBeNull()
    })

    it('toasts a relative path outside every project and the session directory', async () => {
      const { requestOpenFile, toast } = await clickLink('wrote ../../tmp/x.ts:3')

      await vi.waitFor(() => expect(toast()).toBe("/tmp/x.ts isn't in any known project"))
      expect(requestOpenFile).not.toHaveBeenCalled()
    })

    describe('in a listed project', () => {
      beforeEach(() => {
        pathLineMocks.repos = [{ path: '/other/proj' }]
      })

      it('toasts a missing file when the probe answers 404', async () => {
        const { ApiError } = await import('../api/client.js')
        pathLineMocks.getFile = () => Promise.reject(new ApiError('no such path', 404))
        const { requestOpenFile, toast } = await clickLink('at ../../other/proj/gone.ts:3')

        await vi.waitFor(() => expect(toast()).toBe('File not found: /other/proj/gone.ts'))
        expect(requestOpenFile).not.toHaveBeenCalled()
      })

      it('toasts the server reason when the probe answers 400', async () => {
        const { ApiError } = await import('../api/client.js')
        pathLineMocks.getFile = () => Promise.reject(new ApiError('not a file: dir', 400))
        const { toast } = await clickLink('at ../../other/proj/dir:3')

        await vi.waitFor(() => expect(toast()).toBe("Can't open /other/proj/dir: not a file: dir"))
      })

      it('uses an absolute preview if the in-project path resolves outside the project', async () => {
        const { ApiError } = await import('../api/client.js')
        pathLineMocks.getFile = () => Promise.reject(new ApiError('path escapes root', 400))
        const { requestOpenFile, toast } = await clickLink('at /other/proj/outside.ts:3')

        await vi.waitFor(() =>
          expect(requestOpenFile).toHaveBeenCalledWith(
            { kind: 'absolute' },
            '/other/proj/outside.ts',
            3,
          ),
        )
        expect(toast()).toBeNull()
      })

      it('opens the file with no toast when the probe succeeds', async () => {
        const { requestOpenFile, toast } = await clickLink('at /other/proj/a.ts:3')

        await vi.waitFor(() =>
          expect(requestOpenFile).toHaveBeenCalledWith(
            { kind: 'root', root: '/other/proj' },
            'a.ts',
            3,
          ),
        )
        expect(toast()).toBeNull()
      })
    })

    it('opens a path:line link at its line', async () => {
      const { text, requestOpenFile } = await clickLink('at src/foo.ts:42')

      expect(text).toBe('src/foo.ts:42')
      await vi.waitFor(() =>
        expect(requestOpenFile).toHaveBeenCalledWith(
          { kind: 'session', sessionId: 'session-a' },
          'src/foo.ts',
          42,
        ),
      )
    })
  })

  it("opens a markdown link's url through openExternalLink when its label is activated", async () => {
    const { attachPane } = await loadRegistry()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const terminal = lastTerminal()
    terminal.setLine(0, 'see [the docs](https://example.com/) now')

    const links = provideLinks(markdownLinkProvider(terminal), 1)
    links?.[0]?.activate(new MouseEvent('click'), links[0].text)

    expect(openSpy).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer')
    openSpy.mockRestore()
  })

  it('never opens a markdown link whose url has a rejected scheme', async () => {
    const { attachPane } = await loadRegistry()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const terminal = lastTerminal()
    terminal.setLine(0, '[go](javascript:evil)')

    const links = provideLinks(markdownLinkProvider(terminal), 1)
    links?.[0]?.activate(new MouseEvent('click'), links[0].text)

    expect(openSpy).not.toHaveBeenCalled()
    openSpy.mockRestore()
  })

  it('opens the full plain HTTPS URL from every row of a long wrap', async () => {
    const { attachPane } = await loadRegistry()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const terminal = lastTerminal()
    const url = `https://example.com/${'a'.repeat(2400)}?next=/a.html:42`
    const rows = url.match(/.{1,80}/g) ?? []
    rows.forEach((text, index) => terminal.setLine(index, text, index > 0))
    const provider = terminal.linkProviders[2]!

    rows.forEach((_, index) => {
      expect(provideLinks(pathLineProvider(terminal), index + 1)).toBeUndefined()
      const links = provideLinks(provider, index + 1)
      expect(links?.[0]?.text).toBe(url)
      links?.[0]?.activate(new MouseEvent('click'), links[0].text)
    })

    expect(openSpy).toHaveBeenCalledTimes(rows.length)
    expect(
      openSpy.mock.calls.every(
        (args) => args[0] === url && args[1] === '_blank' && args[2] === 'noopener,noreferrer',
      ),
    ).toBe(true)
    openSpy.mockRestore()
  })
})

describe('the OSC 8 link handler', () => {
  // xterm's OscLinkProvider reads `options.linkHandler` in exactly one place, so this is the
  // only structural path an OSC 8 URI can reach `window.open` through — neither the plain URL provider
  // nor the path:line provider (tested above and via pathLineLinks.test.ts) read this option.
  // The accept/reject matrix for `normalizeLinkUrl` itself lives in hyperlinks.test.ts; this
  // test only needs to prove the wiring doesn't hand a hostile scheme straight to the browser.
  it('never opens a hostile javascript: OSC 8 link', async () => {
    const { attachPane } = await loadRegistry()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const linkHandler = lastTerminal().linkHandler
    if (linkHandler === undefined) throw new Error('no linkHandler registered')

    linkHandler.activate(new MouseEvent('click'), 'javascript:alert(1)', {
      start: { x: 1, y: 1 },
      end: { x: 1, y: 1 },
    })

    expect(openSpy).not.toHaveBeenCalled()
    openSpy.mockRestore()
  })
})

describe('external link clicks with mouse reporting', () => {
  const url = 'https://example.com/target'
  const press = '\x1b[<0;4;1M'
  const release = '\x1b[<0;4;1m'
  const drag = '\x1b[<32;8;1M'
  const dragBack = '\x1b[<32;4;1M'
  const wheel = '\x1b[<64;4;1M'

  async function setup(harness: 'codex' | 'claude') {
    const registry = await loadRegistry()
    const { useSettingsStore } = await import('../state/settingsStore.js')
    useSettingsStore
      .getState()
      .setSettings({ deadSessionCap: 10, harness, roots: [], configPath: '/app/config.json' })
    registry.attachPane('session-a', aContainer(), 0)
    const terminal = lastTerminal()
    const { element, linkHandler } = terminal
    if (element === undefined || linkHandler === undefined) throw new Error('no OSC 8 handler')
    const range = { start: { x: 1, y: 1 }, end: { x: 9, y: 1 } }
    element.addEventListener('mouseup', (event) => linkHandler.activate(event, url, range))
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const pointer = (type: string, modifiers?: MouseEventInit): MouseEvent =>
      new MouseEvent(type, { bubbles: true, clientX: 30, clientY: 10, ...modifiers })
    return {
      terminal,
      open,
      detach: () => registry.detachPane('session-a'),
      down(data?: string, modifiers?: MouseEventInit) {
        linkHandler.hover?.(pointer('mousemove', modifiers), url, range)
        if (data !== undefined) {
          element.addEventListener('mousedown', () => terminal.emitData(data), { once: true })
        }
        element.dispatchEvent(pointer('mousedown', modifiers))
      },
      up(data?: string, modifiers?: MouseEventInit) {
        element.dispatchEvent(pointer('mouseup', modifiers))
        if (data !== undefined) terminal.emitData(data)
      },
    }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each([
    { modifier: 'no modifier', code: 0, keys: {} },
    { modifier: 'Ctrl', code: 16, keys: { ctrlKey: true } },
    { modifier: 'Ctrl+Shift', code: 20, keys: { ctrlKey: true, shiftKey: true } },
    { modifier: 'Meta', code: 0, keys: { metaKey: true } },
  ])('opens a stationary Codex link once with $modifier', async ({ code, keys }) => {
    const pane = await setup('codex')
    pane.down(`\x1b[<${code};4;1M`, keys)
    expect(lastSocket().writes).toEqual([])
    pane.up(`\x1b[<${code};4;1m`, keys)

    expect(pane.open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    expect(lastSocket().writes).toEqual([])
    pane.detach()
  })

  it('forwards a Shift-click on a link to extend the Codex selection', async () => {
    const pane = await setup('codex')
    const shiftPress = '\x1b[<4;4;1M'
    const shiftRelease = '\x1b[<4;4;1m'
    pane.down(shiftPress, { shiftKey: true })
    expect(lastSocket().writes).toEqual([shiftPress])
    pane.up(shiftRelease, { shiftKey: true })

    expect(lastSocket().writes).toEqual([shiftPress, shiftRelease])
    expect(pane.open).not.toHaveBeenCalled()
    pane.detach()
  })

  it.each([
    { interruption: 'a drag back to the link', inputs: [drag, dragBack] },
    { interruption: 'a wheel report', inputs: [wheel] },
    { interruption: 'another button release', inputs: ['\x1b[<1;4;1m'] },
  ])('leaves an interrupted gesture with the terminal after $interruption', async ({ inputs }) => {
    const pane = await setup('codex')
    pane.down(press)
    for (const input of inputs) pane.terminal.emitData(input)
    pane.up(release)

    expect(lastSocket().writes).toEqual([press, ...inputs, release])
    expect(pane.open).not.toHaveBeenCalled()
    pane.detach()
  })

  it('opens a middle-clicked link after a primary drag', async () => {
    const pane = await setup('codex')
    pane.down(press)
    pane.terminal.emitData(drag)
    pane.up(release)
    expect(pane.open).not.toHaveBeenCalled()

    const middlePress = '\x1b[<1;4;1M'
    const middleRelease = '\x1b[<1;4;1m'
    pane.down(middlePress, { button: 1 })
    pane.up(middleRelease, { button: 1 })

    expect(lastSocket().writes).toEqual([press, drag, release, middlePress, middleRelease])
    expect(pane.open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    pane.detach()
  })

  it('forwards an unmatched primary release and its press without opening the link', async () => {
    const pane = await setup('codex')
    pane.down(press)
    const unmatched = '\x1b[<0;5;1m'
    pane.up(unmatched)

    expect(lastSocket().writes).toEqual([press, unmatched])
    expect(pane.open).not.toHaveBeenCalled()
    pane.detach()
  })

  it('writes a held press before the custom Shift+Enter input', async () => {
    const pane = await setup('codex')
    pane.down(press)
    pane.terminal.customKeyEventHandler?.(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true }),
    )
    pane.up(release)

    expect(lastSocket().writes).toEqual([press, '\n', release])
    expect(pane.open).not.toHaveBeenCalled()
    pane.detach()
  })

  it('opens a browser link if xterm has no mouse report to send', async () => {
    const pane = await setup('codex')
    pane.down()
    pane.up()

    expect(pane.open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    expect(lastSocket().writes).toEqual([])
    pane.detach()
  })

  it('forwards input that looks like a press outside mousedown', async () => {
    const pane = await setup('codex')
    pane.down()
    pane.terminal.emitData(press)
    pane.up()

    expect(lastSocket().writes).toEqual([press])
    expect(pane.open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    pane.detach()
  })

  it('forwards a held press when mouseup produces no xterm report', async () => {
    vi.useFakeTimers()
    const pane = await setup('codex')
    pane.down(press)
    pane.up()

    vi.runAllTimers()

    expect(lastSocket().writes).toEqual([press])
    expect(pane.open).not.toHaveBeenCalled()
    pane.detach()
  })

  it('discards a held press when the pane detaches before the release fallback', async () => {
    vi.useFakeTimers()
    const pane = await setup('codex')
    pane.down(press)
    pane.up()
    pane.detach()

    vi.runAllTimers()

    expect(lastSocket().writes).toEqual([])
    expect(pane.open).not.toHaveBeenCalled()
  })

  it('opens one Claude link and forwards its mouse reports', async () => {
    const pane = await setup('claude')
    pane.down(press)
    expect(lastSocket().writes).toEqual([press])
    pane.up(release)

    expect(pane.open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    expect(lastSocket().writes).toEqual([press, release])
    pane.detach()
  })
})

describe('the custom key event handler', () => {
  function keyHandler(): (event: KeyboardEvent) => boolean {
    const handler = lastTerminal().customKeyEventHandler
    if (handler === undefined) throw new Error('no handler registered')
    return handler
  }

  it('writes a literal newline to the pty and suppresses xterm for Shift+Enter', async () => {
    const { attachPane } = await loadRegistry()
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true })

    const handled = keyHandler()(event)

    expect(handled).toBe(false)
    expect(event.defaultPrevented).toBe(true)
    expect(lastSocket().writes).toEqual(['\n'])
  })

  it('leaves plain Enter to xterm without writing to the pty', async () => {
    const { attachPane } = await loadRegistry()
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })

    const handled = keyHandler()(event)

    expect(handled).toBe(true)
    expect(event.defaultPrevented).toBe(false)
    expect(lastSocket().writes).toEqual([])
  })

  it('suppresses the keyup that follows a Shift+Enter keydown without writing again', async () => {
    const { attachPane } = await loadRegistry()
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const event = new KeyboardEvent('keyup', { key: 'Enter', shiftKey: true })

    const handled = keyHandler()(event)

    expect(handled).toBe(false)
    expect(lastSocket().writes).toEqual([])
  })
})

describe('fitting a pane with nothing to fit to', () => {
  it('leaves the pty alone when the container has no size', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer()
    attachPane('session-a', container, 0)

    resizeContainer(container, { cols: 2, rows: 1 })

    expect(lastSocket().resizes).toEqual([])
    expect(lastTerminal().resizes).toEqual([{ cols: 80, rows: 24 }])
  })

  it('leaves the pty alone when the fit addon proposes NaN', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)
    const terminalResizes = lastTerminal().resizes.length
    const socketResizes = lastSocket().resizes.length

    resizeContainer(container, { cols: Number.NaN, rows: Number.NaN })

    expect(lastTerminal().resizes).toHaveLength(terminalResizes)
    expect(lastSocket().resizes).toHaveLength(socketResizes)
  })
})

describe('detachPane', () => {
  it('closes the socket, disposes the terminal and stops observing the container', async () => {
    const { attachPane, detachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)

    detachPane('session-a')

    expect(lastSocket().closed).toBe(true)
    expect(lastTerminal().disposed).toBe(true)
    expect(liveObservers()).toEqual([])
  })

  it('makes the next attach build a new pane', async () => {
    const { attachPane, detachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)
    detachPane('session-a')

    attachPane('session-a', container, 0)

    expect(FakeSocket.instances).toHaveLength(2)
    expect(FakeTerminal.instances).toHaveLength(2)
  })

  it('is a no-op for a session with no open pane', async () => {
    const { detachPane } = await loadRegistry()

    expect(() => detachPane('session-none')).not.toThrow()
  })
})

describe('a pane whose socket closed on its own', () => {
  it('is gone from the registry, so the next attach opens a fresh socket', async () => {
    const { attachPane } = await loadRegistry()
    const container = aContainer({ width: '800px', height: '600px' })
    attachPane('session-a', container, 0)
    const first = lastSocket()

    first.handlers.onClose(1000)
    attachPane('session-a', container, 0)

    expect(first.closed).toBe(true)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('marks the session refused when the server refused the attach as already attached', async () => {
    const { attachPane } = await loadRegistry()
    const { useAttachStatusStore } = await import('../state/attachStatusStore.js')
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)

    lastSocket().handlers.onClose(4009)

    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBe('already-attached')
  })

  it('reports retries and leaves a distinct failed status when the attempts are exhausted', async () => {
    const { attachPane } = await loadRegistry()
    const { useAttachStatusStore } = await import('../state/attachStatusStore.js')
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    const socket = lastSocket()

    socket.handlers.onAttachRetry?.(true)
    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBe('retrying')
    expect(socket.closed).toBe(false)

    socket.handlers.onAttachRetry?.(false)
    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBeUndefined()

    socket.handlers.onClose(4500)
    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBe('failed')
    expect(socket.closed).toBe(true)
  })

  it('does not mark the session refused when the pty exits', async () => {
    const { attachPane } = await loadRegistry()
    const { useAttachStatusStore } = await import('../state/attachStatusStore.js')
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)

    lastSocket().handlers.onClose(1000)

    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBeUndefined()
  })

  it('forgets a refusal when the pane is detached', async () => {
    const { attachPane, detachPane } = await loadRegistry()
    const { useAttachStatusStore } = await import('../state/attachStatusStore.js')
    attachPane('session-a', aContainer({ width: '800px', height: '600px' }), 0)
    lastSocket().handlers.onClose(4009)

    detachPane('session-a')

    expect(useAttachStatusStore.getState().statuses.get('session-a')).toBeUndefined()
  })
})
