import type { IBuffer, IBufferLine, ILink } from '@xterm/xterm'

interface TextMatch {
  index: number
  length: number
}

function cellColumn(line: IBufferLine, offset: number, end: boolean): number {
  for (let column = 0; column < line.length;) {
    const cell = line.getCell(column)
    if (cell === undefined) break
    const width = cell.getWidth() || 1
    offset -= cell.getChars().length || 1
    if (offset < 0) return column + (end ? width : 1)
    column += width
  }
  return line.length
}

export function findBufferLinks<Match extends TextMatch>(
  buffer: IBuffer,
  row: number,
  findMatches: (text: string, startsMidLine: boolean) => Match[],
): (Match & Pick<ILink, 'text' | 'range'>)[] {
  if (row < 1 || row > buffer.length) return []
  const current = buffer.getLine(row - 1)
  if (current === undefined) return []

  let first = row
  let head = current
  while (first > 1 && head.isWrapped) {
    const previous = buffer.getLine(first - 2)
    if (previous === undefined) break
    head = previous
    first--
  }

  // Match against the logical line, keeping each visual row's offset for xterm's cell ranges.
  const rows: { line: IBufferLine; offset: number }[] = []
  let text = ''
  for (let line: IBufferLine | undefined = head; line !== undefined;) {
    rows.push({ line, offset: text.length })
    const nextIndex = first + rows.length - 1
    // A full xterm circular buffer can return an earlier row for an out-of-bounds lookup.
    const next = nextIndex < buffer.length ? buffer.getLine(nextIndex) : undefined
    if (!next?.isWrapped) {
      text += line.translateToString(true)
      break
    }
    // Only omit the empty cell left when a wide character wraps early.
    const last = line.getCell(line.length - 1)
    const earlyWrap =
      last?.getChars() === '' && last.getWidth() === 1 && next.getCell(0)?.getWidth() === 2
    text += line.translateToString(false, 0, line.length - Number(earlyWrap))
    line = next
  }

  const rowStart = rows[row - first]!.offset
  const rowEnd = rows[row - first + 1]?.offset ?? text.length
  const links: (Match & Pick<ILink, 'text' | 'range'>)[] = []
  for (const link of findMatches(text, head.isWrapped)) {
    const lastCharacter = link.index + link.length - 1
    // xterm compares provider ranges for overlap on the requested row.
    if (lastCharacter < rowStart || link.index >= rowEnd) continue
    const start = rows.findLastIndex(({ offset }) => offset <= link.index)
    const end = rows.findLastIndex(({ offset }) => offset <= lastCharacter)
    const startRow = rows[start]!
    const endRow = rows[end]!
    links.push({
      ...link,
      text: text.slice(link.index, lastCharacter + 1),
      range: {
        start: {
          x: cellColumn(startRow.line, link.index - startRow.offset, false),
          y: first + start,
        },
        end: { x: cellColumn(endRow.line, lastCharacter - endRow.offset, true), y: first + end },
      },
    })
  }
  return links
}
