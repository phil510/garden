import type { SettingsRequest, SettingsResponse } from '@garden/shared'
import {
  isLaunchCommand,
  isIgnoreAuthors,
  isManageCompaction,
  isPollIntervalMinutes,
  isQuietWindowMinutes,
} from '../config.js'
import type { ConfigPort } from './ports.js'

/** `deadSessionCap`, `roots` and `configPath` are boot-time-static deps — the editable keys go
 *  through the `ConfigPort` for a live read. */
export interface SettingsDeps {
  readonly configPort: ConfigPort
  readonly harnessName: 'claude' | 'codex'
  readonly deadSessionCap: number
  readonly roots: readonly string[]
  readonly configPath: string
}

/** Returns saved commands rather than environment overrides, so saving never persists an override. */
export function getSettings(deps: SettingsDeps): SettingsResponse {
  const file = deps.configPort.read()
  return {
    harness: deps.harnessName,
    deadSessionCap: deps.deadSessionCap,
    roots: [...deps.roots],
    configPath: deps.configPath,
    claudeCommand: file.claudeCommand,
    codexCommand: file.codexCommand,
    reviewPrompt: file.reviewPrompt ?? '',
    ignoreAuthors: [...file.ignoreAuthors],
    quietWindowMinutes: file.quietWindowMinutes,
    pollIntervalMinutes: file.pollIntervalMinutes,
    manageCompaction: file.manageCompaction,
  }
}

const WRITABLE_KEYS = [
  'claudeCommand',
  'codexCommand',
  'reviewPrompt',
  'ignoreAuthors',
  'quietWindowMinutes',
  'pollIntervalMinutes',
  'manageCompaction',
] as const

const VALID_VALUE: Record<(typeof WRITABLE_KEYS)[number], (value: unknown) => boolean> = {
  claudeCommand: isLaunchCommand,
  codexCommand: isLaunchCommand,
  reviewPrompt: (value) => typeof value === 'string',
  ignoreAuthors: isIgnoreAuthors,
  quietWindowMinutes: isQuietWindowMinutes,
  pollIntervalMinutes: isPollIntervalMinutes,
  manageCompaction: isManageCompaction,
}

/** The first problem with `body` as a settings patch, or null when it is a non-empty subset of
 *  the writable keys with valid values. Unknown keys are a problem, not ignored. */
export function settingsRequestProblem(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return 'settings request must be an object'
  }
  const entries = Object.entries(body)
  if (entries.length === 0) return 'settings request must set at least one key'
  for (const [key, value] of entries) {
    const valid = (WRITABLE_KEYS as readonly string[]).includes(key)
      ? VALID_VALUE[key as (typeof WRITABLE_KEYS)[number]]
      : undefined
    if (valid === undefined) return `unknown setting "${key}"`
    if (!valid(value)) return `invalid value for "${key}"`
  }
  return null
}

/** Validates before writing; the port's refusal (an unusable on-disk file) propagates
 *  uncaught for the caller to map. */
export function updateSettings(deps: SettingsDeps, request: SettingsRequest): void {
  const problem = settingsRequestProblem(request)
  if (problem !== null) throw new Error(problem)
  deps.configPort.write(request)
}
