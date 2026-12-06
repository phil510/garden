export interface PathLineLink {
  path: string
  /** Null for a bare path with no `:line` suffix: open the file without jumping anywhere. */
  line: number | null
  /** Offset into the scanned text where the match starts, so a caller can map it back to a
   *  buffer column. */
  index: number
  length: number
}

const CANDIDATE =
  /(?<quote>["'`])(?<quoted>\/[^\r\n]*?)\k<quote>(?::(?<quotedLine>\d+))?|(?:\/[\p{L}\p{M}\p{N}_@+.\-/]+|[\w.\-/]+)(?::(?<line>\d+))?/gu
const QUOTED_LOCATION = /^(.+?):(\d+)(?::\d+)?$/
const FILE_EXTENSION = /\.[a-z][a-z0-9]{0,4}$/
const TOKEN_START_PREFIX = /[\s([{<"'`]/
const ABSOLUTE_TOKEN_END = /^(?:[)\]}>"'`,.;!?]*)(?:\s|$)/

function urlTokenPrefix(text: string, index: number): string {
  let start = index
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--
  return text.slice(start, index)
}

function insideUrl(text: string, index: number): boolean {
  const end = text.indexOf(' ', index)
  return (urlTokenPrefix(text, index) + text.slice(index, end === -1 ? undefined : end)).includes(
    '://',
  )
}

/**
 * Finds file links in a line of terminal output: `path:line` (a trailing `:column` is matched
 * but ignored) and bare paths. A `path:line` candidate whose path has neither a `.` nor a `/` is
 * dropped — otherwise `Error:42` or the port half of `host:8080` would read as a link. Any
 * candidate containing `//` is dropped: that is always a URL authority (`http://host`), never a
 * real file path.
 *
 * A bare relative path must end in a short lowercase extension (`src/foo.ts`, `package.json`),
 * which keeps prose, identifiers, versions and slash-joined words from linking, and must start
 * a token, so the tail of a URL (`localhost:5173/src/App.tsx`, `?next=/x.html`) is never
 * claimed ahead of the URL provider. `continuesPreviousRow` marks a line whose beginning
 * has scrolled out of the buffer. Dotted member access like `console.log` looks like a
 * filename and links. Absolute paths can be extensionless, and quotes allow spaces in them.
 */
export function findPathLineLinks(text: string, continuesPreviousRow = false): PathLineLink[] {
  const links: PathLineLink[] = []
  for (const match of text.matchAll(CANDIDATE)) {
    const [full] = match
    const { quoted, quotedLine, line: lineText } = match.groups ?? {}
    if (quoted !== undefined) {
      if (!insideUrl(text, match.index)) {
        const location = quotedLine === undefined ? QUOTED_LOCATION.exec(quoted) : null
        const line = quotedLine ?? location?.[2]
        links.push({
          path: location?.[1] ?? quoted,
          line: line === undefined ? null : Number(line),
          index: match.index + 1,
          length: quoted.length,
        })
      }
      continue
    }
    if (match.index === 0 && continuesPreviousRow) continue
    if (lineText !== undefined) {
      const path = full.slice(0, full.lastIndexOf(':'))
      if (path.includes('//') || /:\/\/.*[?#]/.test(urlTokenPrefix(text, match.index))) continue
      if (!path.includes('.') && !path.includes('/')) continue
      links.push({ path, line: Number(lineText), index: match.index, length: full.length })
      continue
    }
    const path = full.replace(/\.+$/, '')
    if (path === '' || path.includes('//') || (!path.startsWith('/') && !FILE_EXTENSION.test(path)))
      continue
    const before = match.index === 0 ? undefined : text[match.index - 1]
    if (before !== undefined && !TOKEN_START_PREFIX.test(before)) continue
    if (insideUrl(text, match.index)) continue
    if (path.startsWith('/') && !ABSOLUTE_TOKEN_END.test(text.slice(match.index + full.length))) {
      continue
    }
    links.push({ path, line: null, index: match.index, length: path.length })
  }
  return links
}
