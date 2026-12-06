import type { FileResponse } from '@garden/shared'
import { getAbsoluteFile, getFile } from '../../api/client'
import type { OpenFileRequest } from '../../state/localStore'

export type ViewerSource = OpenFileRequest['source'] & { path: string }

/** A transient file shown on top of the persisted one. It lives only while the panel's
 *  root and open file are what they were when it opened. */
export interface TransientFile {
  source: Exclude<ViewerSource, { kind: 'root' }>
  root: string | null
  openFile: string | null
}

/** The transient file if the panel's root and open file are still the ones it opened against,
 *  else null — the caller stores the result, so a change drops it for good. */
export function liveTransient(
  root: string | null,
  openFile: string | null,
  transient: TransientFile | null,
): TransientFile | null {
  return transient !== null && transient.root === root && transient.openFile === openFile
    ? transient
    : null
}

/** The file the viewer should show: a live transient file, else the root's open file. */
export function activeSource(
  root: string | null,
  openFile: string | null,
  transient: TransientFile | null,
): ViewerSource | null {
  const live = liveTransient(root, openFile, transient)
  if (live !== null) return live.source
  if (root !== null && openFile !== null) return { kind: 'root', root, path: openFile }
  return null
}

export function sourceKey(source: ViewerSource): string {
  switch (source.kind) {
    case 'root':
      return `root ${source.root} ${source.path}`
    case 'session':
      return `session ${source.sessionId} ${source.path}`
    case 'absolute':
      return `absolute ${source.path}`
  }
}

export function fetchViewerFile(source: ViewerSource): Promise<FileResponse> {
  if (source.kind === 'absolute') return getAbsoluteFile(source.path)
  return getFile(
    source.kind === 'root' ? { root: source.root } : { sessionId: source.sessionId },
    source.path,
  )
}

/** Whether a refetch brought nothing new, so the viewer can keep its view mode and scroll. */
export function sameFileContent(a: FileResponse, b: FileResponse): boolean {
  if (a.kind !== b.kind || a.path !== b.path) return false
  switch (a.kind) {
    case 'text':
      return b.kind === 'text' && a.text === b.text && a.truncated === b.truncated
    case 'image':
      return (
        b.kind === 'image' &&
        a.mimeType === b.mimeType &&
        a.truncated === b.truncated &&
        (a.truncated || (!b.truncated && a.data === b.data))
      )
    case 'binary':
      return true
  }
}

/** The outcome of the viewer's last fetch for `key`: the file, or why it couldn't be loaded. */
export interface LoadedFile {
  key: string
  result: { kind: 'file'; file: FileResponse } | { kind: 'error'; message: string }
}

/** The value to store after a fetch for `key` resolves. Keeps `current` by reference only when
 *  both are the same file for the same key with nothing new, so a refresh doesn't reset the
 *  view mode or re-tokenize; an error always replaces stale content, and vice versa. */
export function nextLoaded(
  current: LoadedFile | null,
  key: string,
  result: LoadedFile['result'],
): LoadedFile {
  if (
    current !== null &&
    current.key === key &&
    current.result.kind === 'file' &&
    result.kind === 'file' &&
    sameFileContent(current.result.file, result.file)
  ) {
    return current
  }
  return { key, result }
}

/** Whether a file is selected but has no result yet. `current` is the result for the selected
 *  source only — one left over from another source counts as none, so a switch reads as loading
 *  rather than as "No file open". */
export function isLoading(
  source: ViewerSource | null,
  current: LoadedFile['result'] | null,
): boolean {
  return source !== null && current === null
}
