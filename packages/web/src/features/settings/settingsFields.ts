import type { SettingsRequest, SettingsResponse } from '@garden/shared'

/** The modal's editable fields as the values the inputs hold. */
export interface SettingsFields {
  harness: SettingsResponse['harness']
  launchCommand: string
  reviewPrompt: string
  ignoreAuthors: string
  quietWindowMinutes: string
  pollIntervalMinutes: string
  manageCompaction: boolean
}

export function fieldsFromSettings(settings: SettingsResponse): SettingsFields {
  return {
    harness: settings.harness,
    launchCommand: settings.harness === 'codex' ? settings.codexCommand : settings.claudeCommand,
    reviewPrompt: settings.reviewPrompt,
    ignoreAuthors: settings.ignoreAuthors.join(', '),
    quietWindowMinutes: String(settings.quietWindowMinutes),
    pollIntervalMinutes: String(settings.pollIntervalMinutes),
    manageCompaction: settings.manageCompaction,
  }
}

/** Splits on commas and whitespace; drops empties and repeats, keeping first-seen order. */
export function parseAuthors(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))]
}

/** A whole number of at least `min`, or null — blank, fractional and non-numeric text are all invalid. */
export function parseMinutes(text: string, min: number): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return value >= min ? value : null
}

/** The message naming the invalid field, or null when every field is valid. */
export function settingsProblem(fields: SettingsFields): string | null {
  if (fields.launchCommand.trim() === '') return 'Launch command must not be blank.'
  if (
    parseMinutes(fields.quietWindowMinutes, 0) === null ||
    parseMinutes(fields.pollIntervalMinutes, 1) === null
  ) {
    return 'Minutes must be whole numbers: quiet window 0 or more, poll interval 1 or more.'
  }
  return null
}

/** The request the fields describe, or null when any field is invalid. */
export function toSettingsRequest(fields: SettingsFields): SettingsRequest | null {
  const quietWindowMinutes = parseMinutes(fields.quietWindowMinutes, 0)
  const pollIntervalMinutes = parseMinutes(fields.pollIntervalMinutes, 1)
  if (fields.launchCommand.trim() === '') return null
  if (quietWindowMinutes === null || pollIntervalMinutes === null) return null
  return {
    [fields.harness === 'codex' ? 'codexCommand' : 'claudeCommand']: fields.launchCommand,
    reviewPrompt: fields.reviewPrompt,
    ignoreAuthors: parseAuthors(fields.ignoreAuthors),
    quietWindowMinutes,
    pollIntervalMinutes,
    manageCompaction: fields.manageCompaction,
  }
}
