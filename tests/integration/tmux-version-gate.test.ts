import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkTmuxServerVersion,
  checkTmuxVersion,
} from '../../packages/server/src/adapters/tmux.js'
import { withTmuxServer } from './support/tmux-server.js'

const execFileAsync = promisify(execFile)

// The pure threshold logic (assertTmuxVersion) is unit-tested beside its source. This
// proves the `tmux -V` process boundary itself: the real binary on this machine, and
// the real ENOENT/EACCES a missing or unrunnable binary produces — nothing here is mocked.

describe('checkTmuxVersion', () => {
  it('resolves against the real tmux on this machine (CI builds 3.6a; local dev needs 3.6+)', async () => {
    await expect(checkTmuxVersion()).resolves.toBeUndefined()
  })

  describe('against a controlled PATH', () => {
    const originalPath = process.env.PATH
    let dir: string | undefined

    afterEach(() => {
      process.env.PATH = originalPath
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    })

    it('throws a tailored "not installed" message on the real ENOENT', async () => {
      dir = mkdtempSync(join(tmpdir(), 'garden-no-tmux-'))
      process.env.PATH = dir

      await expect(checkTmuxVersion()).rejects.toThrow(
        'tmux is not installed — install it and try again',
      )
    })

    it('throws a generic "could not run" message on a real non-ENOENT failure (EACCES)', async () => {
      dir = mkdtempSync(join(tmpdir(), 'garden-unrunnable-tmux-'))
      const fakeTmux = join(dir, 'tmux')
      writeFileSync(fakeTmux, '#!/bin/sh\necho not actually tmux\n', { mode: 0o644 })
      process.env.PATH = dir

      await expect(checkTmuxVersion()).rejects.toThrow(/could not run tmux/)
    })
  })
})

describe('checkTmuxServerVersion', () => {
  it('allows a socket with no server', async () => {
    await withTmuxServer(async ({ socket }) => {
      await expect(checkTmuxServerVersion(socket)).resolves.toBeUndefined()
    })
  })

  it('reports a socket connection error other than an absent server', async () => {
    await withTmuxServer(async ({ socket }) => {
      const invalidSocket = socket.padEnd(256, 'x')
      await expect(checkTmuxServerVersion(invalidSocket)).rejects.toThrow(invalidSocket)
    })
  })

  it('accepts a supported server even before it has any sessions', async () => {
    await withTmuxServer(async ({ socket, confPath }) => {
      await execFileAsync('tmux', [
        '-L',
        socket,
        '-f',
        confPath,
        'start-server',
        ';',
        'set-option',
        '-s',
        'exit-empty',
        'off',
      ])

      await expect(checkTmuxServerVersion(socket)).resolves.toBeUndefined()
    })
  })
})
