import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG_FILE, patchConfigFile, readConfigFile } from '../config.js'
import type { ConfigPort } from './ports.js'
import { getSettings, updateSettings } from './settings.js'

function fakeConfigPort(overrides: Partial<ConfigPort> = {}): ConfigPort {
  return {
    read: () => {
      throw new Error('not used by this test')
    },
    write: () => {
      throw new Error('not used by this test')
    },
    ...overrides,
  }
}

describe('getSettings', () => {
  it("returns the deps' static fields plus the config port's live claudeCommand", () => {
    const result = getSettings({
      configPort: fakeConfigPort({
        read: () => ({ ...DEFAULT_CONFIG_FILE, claudeCommand: 'ec bedrock launch claude --' }),
      }),
      harnessName: 'claude' as const,
      deadSessionCap: 25,
      roots: ['/work'],
      configPath: '/app/config.json',
    })

    expect(result).toEqual({
      roots: ['/work'],
      configPath: '/app/config.json',
      harness: 'claude',
      codexCommand: 'codex',
      deadSessionCap: 25,
      claudeCommand: 'ec bedrock launch claude --',
      reviewPrompt: '',
      ignoreAuthors: [],
      quietWindowMinutes: 3,
      pollIntervalMinutes: 5,
      manageCompaction: true,
    })
  })
})

describe('getSettings watch settings', () => {
  it('reports the values the config port holds right now', () => {
    let file = { ...DEFAULT_CONFIG_FILE }
    const deps = {
      configPort: fakeConfigPort({ read: () => file }),
      harnessName: 'claude' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
    }

    file = {
      ...file,
      ignoreAuthors: ['dependabot'],
      quietWindowMinutes: 0,
      pollIntervalMinutes: 9,
    }

    expect(getSettings(deps)).toMatchObject({
      ignoreAuthors: ['dependabot'],
      quietWindowMinutes: 0,
      pollIntervalMinutes: 9,
    })
  })
})

describe('getSettings project roots', () => {
  it('keeps reporting the boot-time roots after the config file changes', () => {
    const result = getSettings({
      configPort: fakeConfigPort({ read: () => ({ ...DEFAULT_CONFIG_FILE, roots: ['/added'] }) }),
      harnessName: 'claude' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
    })

    expect(result.roots).toEqual([])
  })
})

describe('settings round trip', () => {
  it('serves a saved value on the next read without a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'garden-settings-'))
    try {
      const path = join(dir, 'config.json')
      const deps = {
        configPort: {
          read: () => readConfigFile(path),
          write: (patch: Parameters<typeof patchConfigFile>[1]) => patchConfigFile(path, patch),
        },
        harnessName: 'claude' as const,
        deadSessionCap: 10,
        roots: [],
        configPath: '/app/config.json',
      }

      updateSettings(deps, {
        pollIntervalMinutes: 12,
        ignoreAuthors: ['bot'],
        manageCompaction: false,
      })

      expect(getSettings(deps)).toMatchObject({
        pollIntervalMinutes: 12,
        ignoreAuthors: ['bot'],
        manageCompaction: false,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads a configured review prompt and saves or clears it through the same config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'garden-review-prompt-settings-'))
    try {
      const path = join(dir, 'config.json')
      const deps = {
        configPort: {
          read: () => readConfigFile(path),
          write: (patch: Parameters<typeof patchConfigFile>[1]) => patchConfigFile(path, patch),
        },
        harnessName: 'codex' as const,
        deadSessionCap: 10,
        roots: [],
        configPath: path,
      }
      patchConfigFile(path, { reviewPrompt: '$pr-walkthrough {number}' })
      expect(getSettings(deps).reviewPrompt).toBe('$pr-walkthrough {number}')

      const updated = 'Review PR {number}\nFocus on regressions.'
      updateSettings(deps, { reviewPrompt: updated })
      expect(deps.configPort.read().reviewPrompt).toBe(updated)
      expect(getSettings(deps).reviewPrompt).toBe(updated)

      updateSettings(deps, { reviewPrompt: '' })
      expect(deps.configPort.read().reviewPrompt).toBeUndefined()
      expect(getSettings(deps).reviewPrompt).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('updateSettings', () => {
  const deps = () => {
    const writes: unknown[] = []
    return {
      writes,
      deps: {
        configPort: fakeConfigPort({
          write: (patch) => {
            writes.push(patch)
          },
        }),
        harnessName: 'claude' as const,
        deadSessionCap: 10,
        roots: [],
        configPath: '/app/config.json',
      },
    }
  }

  it('writes a subset that omits claudeCommand', () => {
    const { writes, deps: d } = deps()
    updateSettings(d, { quietWindowMinutes: 0, ignoreAuthors: ['bot'] })
    expect(writes).toEqual([{ quietWindowMinutes: 0, ignoreAuthors: ['bot'] }])
  })

  it.each([
    [{ quietWindowMinutes: -1 }],
    [{ quietWindowMinutes: 1.5 }],
    [{ pollIntervalMinutes: 0 }],
    [{ pollIntervalMinutes: 2.5 }],
    [{ ignoreAuthors: ['ok', 3] }],
    [{ ignoreAuthors: 'bot' }],
    [{ manageCompaction: 'off' }],
    [{ reviewPrompt: 123 }],
    [{ unknownKey: 1 }],
    [{}],
  ])('rejects %j without writing', (body) => {
    const { writes, deps: d } = deps()
    expect(() => updateSettings(d, body as never)).toThrow()
    expect(writes).toHaveLength(0)
  })

  it('validates claudeCommand before calling write', () => {
    const writes: unknown[] = []
    const deps = {
      configPort: fakeConfigPort({
        write: (patch) => {
          writes.push(patch)
        },
      }),
      harnessName: 'claude' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
    }

    for (const invalid of ['', '   ']) {
      expect(() => updateSettings(deps, { claudeCommand: invalid })).toThrow(/claudeCommand/)
    }
    expect(writes).toHaveLength(0)
  })

  it('calls configPort.write with the validated patch', () => {
    const writes: unknown[] = []
    const deps = {
      configPort: fakeConfigPort({
        write: (patch) => {
          writes.push(patch)
        },
      }),
      harnessName: 'claude' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
    }

    updateSettings(deps, { claudeCommand: 'tsx scripts/fake-claude.ts' })

    expect(writes).toEqual([{ claudeCommand: 'tsx scripts/fake-claude.ts' }])
  })

  it("lets the port's refusal propagate rather than swallowing it", () => {
    const deps = {
      configPort: fakeConfigPort({
        write: () => {
          throw new Error('existing file is invalid')
        },
      }),
      harnessName: 'claude' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
    }

    expect(() => updateSettings(deps, { claudeCommand: 'claude' })).toThrow(
      'existing file is invalid',
    )
  })
})

it('persists and reports the Codex command without changing the Claude command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'garden-codex-settings-'))
  try {
    const path = join(dir, 'config.json')
    const deps = {
      harnessName: 'codex' as const,
      deadSessionCap: 10,
      roots: [],
      configPath: '/app/config.json',
      configPort: {
        read: () => readConfigFile(path),
        write: (patch: Parameters<typeof patchConfigFile>[1]) => patchConfigFile(path, patch),
      },
    }
    updateSettings(deps, { codexCommand: 'custom-codex --flag' })
    expect(getSettings(deps)).toMatchObject({
      harness: 'codex',
      codexCommand: 'custom-codex --flag',
      claudeCommand: 'claude',
    })
    expect(() => updateSettings(deps, { codexCommand: ' ' })).toThrow(/codexCommand/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
