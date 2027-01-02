// Fixtures for the Claude plugin's monitor and ship-it scripts.
// Run real subprocesses against isolated files, per docs/testing.md.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDirectory } from './temp-directories.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export const EVENTS_MONITOR_SH = join(
  REPO_ROOT,
  'plugins',
  'garden-claude',
  'monitors',
  'events.sh',
)

const SHIP_IT_SCRIPTS_DIR = join(
  REPO_ROOT,
  'plugins',
  'garden-claude',
  'skills',
  'ship-it',
  'scripts',
)

export const PIPELINE_INIT_SH = join(SHIP_IT_SCRIPTS_DIR, 'pipeline-init.sh')
export const PIPELINE_STATUS_SH = join(SHIP_IT_SCRIPTS_DIR, 'pipeline-status.sh')
export const PIPELINE_FINISH_SH = join(SHIP_IT_SCRIPTS_DIR, 'pipeline-finish.sh')

export function tempClaudeDir(): string {
  return tempDirectory('garden-claude-plugin-test-')
}
