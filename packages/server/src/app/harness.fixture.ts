import type { HarnessPort } from './ports.js'
import type { SessionTargetDeps } from './sessionTargets.js'

export function fakeHarness(): HarnessPort {
  return {
    spawnCommand: () => ['harness-spawn'],
    resumeCommand: () => ['harness-resume'],
    parseHook: () => null,
    transcripts: {
      listFiles: () => Promise.resolve([]),
      accepts: () => false,
      readRecord: () => Promise.resolve(null),
    },
    readSessionMetadata: () => Promise.resolve({ names: {}, skipped: 0 }),
  }
}

/** What `resolveSessionTarget` needs beside a projection, for tests that only address sessions
 *  by id or by tmux name. */
export const noLiveSessions = (): Pick<SessionTargetDeps, 'tmux' | 'harness'> => ({
  tmux: { listPanes: () => Promise.resolve([]) },
  harness: {},
})
