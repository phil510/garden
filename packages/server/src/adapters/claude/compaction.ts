import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Claude Code compacts about 33K tokens below this window, so near 217K. It caps the window at
 *  the model's own, which makes smaller models compact earlier. */
const COMPACT_WINDOW = 250_000

/** Settings that hold the compaction point against the user's own config and environment.
 *  Claude Code compacts at the lower of its own threshold and the percentage override, so 100
 *  cancels a lower percentage set elsewhere. */
export const COMPACTION_SETTINGS = {
  autoCompactEnabled: true,
  env: {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(COMPACT_WINDOW),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '100',
    DISABLE_AUTO_COMPACT: '0',
  },
} as const

/** Writes the status-note hook script and returns the command that runs it. */
export function writeCompactionHook(appDir: string): string {
  mkdirSync(appDir, { recursive: true })
  const script = join(appDir, 'claude-compaction.cjs')
  writeFileSync(script, COMPACTION_SCRIPT, { mode: 0o600 })
  return `${shellQuote(process.execPath)} ${shellQuote(script)} || true`
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

// Asks the main session for a status note once per compaction cycle, then points it back at the
// note after compaction. Best-effort throughout: any failure exits silently, because a session
// without a note is better off than one a hook interrupts.
const COMPACTION_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');

// Claude Code compacts this far below the window, to leave room for the summary.
const COMPACT_BUFFER = 33000;
// Usage is read from the last reply, so this has to absorb the tool results added since then as
// well as the turn that writes the note.
const WARNING_MARGIN = 40000;
const TAIL_BYTES = 1024 * 1024;

// Context use as of the last reply: null when compaction has emptied it since, undefined when
// the text holds neither a reply nor a compaction.
function lastUsage(text) {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    let record;
    try { record = JSON.parse(lines[index]); } catch { continue; }
    if (record?.type === 'system' && record.subtype === 'compact_boundary') return null;
    const usage = record?.type === 'assistant' ? record.message?.usage : undefined;
    if (usage) {
      return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) + (usage.output_tokens ?? 0);
    }
  }
  return undefined;
}

// Runs on every tool call, so it reads the whole transcript only when one line fills the tail.
function contextTokens(transcript) {
  const fd = fs.openSync(transcript, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const tail = lastUsage(buffer.toString('utf8', 0, read));
    return tail === undefined && start > 0 ? lastUsage(fs.readFileSync(transcript, 'utf8')) : tail;
  } finally {
    fs.closeSync(fd);
  }
}

function warn(input, marker) {
  if (fs.existsSync(marker)) return;
  const configured = Number(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const window = Math.min(configured, input.context_window?.context_window_size ?? configured);
  const threshold = window - COMPACT_BUFFER - WARNING_MARGIN;
  const tokens = contextTokens(input.transcript_path);
  if (typeof tokens !== 'number' || !(tokens >= threshold)) return;
  // Before the output: a Stop hook that warned without leaving a marker would continue every turn.
  fs.writeFileSync(marker, '', { flag: 'wx' });
  const text = 'Context is at or past ' + Math.floor(threshold / 1000) + 'K tokens; compaction may happen soon. ' +
    'Before doing more work, write (or overwrite) "compaction-status.md" in your scratchpad directory, capped at ' +
    'roughly 40 lines: the goal you are working toward, the key decisions made so far and why, any skills the user ' +
    'called out by name or that you are relying on for this work, the current state, the concrete next step, and ' +
    'pointers to durable workstream files (plan, spec, ticket, PR) rather than a log of what happened. This file is ' +
    'what gets restored after compaction, so write it for a reader with no memory of this conversation.';
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text },
  }) + '\n');
}

function recover(scratchpad, marker) {
  const note = path.join(scratchpad, 'compaction-status.md');
  const state = fs.existsSync(note)
    ? 'Compaction happened. Just before it, you wrote what you knew about your own state to:\n' + note + '\n\n' +
      'Treat its contents as a set of claims, not settled fact: check them against the repo and the workstream files ' +
      'it points to before acting on them, since the world may have moved since you wrote it. Read the file in full ' +
      "before doing anything else, unless a complete copy of it is already in your context from the harness's restore."
    : 'Compaction happened, but no "compaction-status.md" was written before it, so there is no on-disk summary of ' +
      'your prior state. Whatever summary Claude Code itself resumed you with is still just claims, not settled ' +
      'fact: check them against the repo before acting on them.';
  // Skills named earlier in the session are the easiest thing for a summary to drop.
  process.stdout.write(state + '\n' +
    'Re-check the available skills now and invoke every one that matches your task, including any the user named ' +
    'earlier in this session, whether or not they appear in any status file or your resumed summary. Compaction does ' +
    'not cancel an earlier instruction to use a skill.\n');
  fs.rmSync(marker, { force: true });
}

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const scratchpad = input.scratchpad_dir;
  // A subagent's events carry the main session's transcript and scratchpad.
  if (!input.agent_id && scratchpad && fs.statSync(scratchpad).isDirectory()) {
    const marker = path.join(scratchpad, '.compaction-warned');
    if (input.hook_event_name === 'SessionStart') recover(scratchpad, marker);
    else warn(input, marker);
  }
} catch {}
`
