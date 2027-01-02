# garden

A local web console for running many Claude Code or Codex sessions at once across many repos and worktrees. Each instance runs one harness. tmux owns its processes; garden is a viewport and control surface over them, so closing garden or restarting its server never touches a running session.

## Packages

```text
packages/
  server/     # Node 22, Fastify, ws — owns tmux and git, serves the API and the built client
  web/        # React, Vite, xterm.js — the console UI
  shared/     # API types shared between server and web
```

`docs/architecture.md` describes how the server and client are laid out inside those packages, and the import rules between layers.

## Prerequisites

- Node 22
- pnpm
- tmux 3.6 or newer — required, not optional. garden has no Windows support, because tmux doesn't run there. Below 3.6, `utempter_remove_record` resets `SIGCHLD` to `SIG_DFL` around its own fork-and-wait, discarding the exiting pane's `SIGCHLD` so `pane_dead_status` never gets set ([tmux/tmux#4559](https://github.com/tmux/tmux/issues/4559), fixed in 3.6). Ubuntu 24.04's apt package is tmux 3.4; install a newer tmux from another source on that distro.

## Setup

```bash
pnpm install
```

That is all: lefthook installs the pre-commit hook itself when its package build script runs, so
there is no separate step. If the hook ever goes missing, `pnpm rebuild lefthook` restores it.

**Pre-commit gate.** lefthook runs typecheck, lint, formatting, and unit tests on every commit. CI runs those plus a workspace build and the integration tier, which needs tmux — so a clean commit is a good signal, not a guarantee of a green PR.

## Configuration

Use `garden --claude` or `garden --codex` to start or open the selected instance. Put the flag
before a command to target that instance, for example `garden --claude ls` or
`garden --codex stop`. The flags are mutually exclusive. A flag takes precedence over
`GARDEN_HARNESS`. With neither set, Garden selects Claude.

Claude defaults to port `4310`, tmux socket `garden-claude`, and app directory `~/.garden-claude`.
Existing Claude installs need the [coordinated migration](docs/2026-11-16-claude-instance-migration.md) before adopting these defaults.
Codex defaults to port `4311`, socket `garden-codex`, and app directory `~/.garden-codex`.

`GARDEN_TMUX_SOCKET` and `GARDEN_APP_DIR` override the selected harness's socket and app
directory. For the port, `GARDEN_PORT` takes precedence over the config file, followed by the
harness default. All three environment overrides still apply when you pass a harness flag.

Garden sets those three variables in every pane it launches or resumes, using the effective
instance values. A harness flag typed in a pane can still reach that pane's server or tmux
socket through the inherited values. To use the other harness's own settings, run the command
from a shell without those overrides or unset them for that invocation.

garden reads `<appDir>/config.json` on startup, writing a default one on first run. Fields:

- `port` — the port the server listens on. Default `4310` for Claude or `4311` for Codex; `GARDEN_PORT` takes precedence.
- `roots` — the repo roots garden scans for sessions. Default `[]`, so set it before garden can
  list any repos, for example `["~/code", "/srv/repos"]`. Only a leading `~` or `~/` is expanded;
  `~user` and environment variables are not. Each repo directly under a root is listed with its
  worktrees, found under `<repo>/.worktrees/` or, for a bare clone kept in `<repo>/.bare/` with a
  `.git` file pointing at it, beside the clone. Applies after a restart.
- `permissionMode` — `"default"` or `"bypassPermissions"`. Default `"default"`. `"bypassPermissions"`
  applies to new Codex sessions and to new or resumed Claude sessions. Codex resumes retain
  the conversation's saved permissions; use `/permissions` in its terminal to change them.
- `deadSessionCap` — dead sessions shown per repo group, swarm group and Solo block before "Show N more"; a whole number
  1–1000. Default `10`. Applies after a restart and a page reload.
- `claudeCommand` — the command used to launch Claude Code. Default `"claude"`. Split on
  whitespace into argv with no shell-style quoting or escaping, so a wrapper like
  `"ec bedrock launch claude --"` works but a quoted argument does not. Editable from the
  settings panel in the app (the gear icon in the topbar); `GARDEN_CLAUDE_COMMAND` still takes
  precedence when set. A saved change applies to the next new or resumed session — no restart
  required — but leaves already-running sessions on whatever command spawned them.
- `codexCommand` — the Codex launch command, default `"codex"`, with the same argv splitting
  and live settings behavior as `claudeCommand`. `GARDEN_CODEX_COMMAND` takes precedence.
- `ignoreAuthors` — PR comment and review authors whose activity a watch does not report. Default
  `[]`.
- `quietWindowMinutes` — minutes of PR quiet required before a digest is delivered; a whole
  number, `0` allowed. Default `3`.
- `pollIntervalMinutes` — minutes between PR polls; a positive whole number. Default `5`.

- `manageCompaction` — whether Garden sets when its sessions compact and runs the hooks that save
  and restore a status note around it. Default `true`. See [Compaction](#compaction). Applies to
  the next new or resumed session.

  These four are also editable from the settings panel, and a saved change is read on the next
  use — no restart required.

- `reviewPrompt` — optional first prompt for a session that Start creates from a review request;
  `{number}` becomes the PR number. Use **PR review command** in Settings to edit it for the
  active harness. Leave it blank to start without an initial prompt. Use the harness's own
  syntax, such as `/pr-walkthrough {number}` for Claude Code or `$pr-walkthrough {number}` for
  Codex. Each Start reads the current setting. If a PR already has a linked session, Start
  opens it without sending a prompt.

## Session history

Garden retains dead sessions for 30 days after their last transcript activity. Sessions on the
stage or with an open alert, PR watch or event pipe stay available while that state persists.
After a session expires, it leaves the sidebar and `garden ls`, and `garden resume` can no
longer find it.

Garden leaves transcript files to the harness. If the harness still has the conversation, use
`claude --resume <native-id>` or `codex resume <native-id>` in a terminal. Use the harness's
conversation ID, which can differ from Garden's ID. Claude Code has its own transcript cleanup.
For Codex, `--cd <directory>` selects a working directory if the original checkout is gone.
[Claude Code sessions](https://code.claude.com/docs/en/sessions#resume-by-session-id-or-name)
[Codex CLI reference](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-resume)

A standalone resume runs outside Garden's tmux session. Fresh activity can restore the Garden row
as a dead session if it reaches a watched Claude transcript or the Codex rollout already bound
to that Garden session.

## Compaction

While **Let Garden manage compaction** is on in Settings, sessions that Garden starts or resumes
compact near 217K tokens, or earlier when the model's context window is too small for that. About
40K tokens beforehand, a hook asks the agent to write a short status note. After compaction,
another hook points the agent back to the note.

Garden passes its values at launch, so they win over your own compaction settings. In Claude
sessions `/autocompact` has no effect. The exception is `DISABLE_COMPACT`, which turns off all
compaction in Claude Code and which Garden cannot override. Sessions started outside Garden use
your own settings and get no status-note hooks.

Turn the setting off to use your own compaction settings with no hooks from Garden. Claude and Codex
instances each have their own setting. Running sessions keep what they were launched with.

### Upgrading from plugin-supplied hooks

The Garden plugins used to ship the status-note hooks. Upgrade in this order, so that sessions are
never without them:

1. Upgrade Garden itself: pull, run `pnpm build`, then run `garden stop` and start it again. Repeat
   for each instance you run.
2. For Codex, start a session and approve Garden's changed hooks when Codex asks. This is needed
   once. Later plugin updates, hook script changes and turning the setting off and on do not ask
   again.
3. Update the plugins: `claude plugin update garden-claude@garden` for Claude Code and
   `codex plugin marketplace upgrade garden` for Codex.
4. Kill and resume running sessions when convenient, to move them to the new hooks.

Until step 3 a session can run both copies, so a warning or recovery message may appear twice.
You can also remove any compaction limit you set in your own config for the old hooks.

## Codex sessions

On first use, review and trust Garden's hooks in Codex's native hook review or `/hooks` UI.
Codex saves consent for unchanged hook definitions; changes to the hook declaration, Node
executable path or Garden app directory can require another review. Garden does not approve
hooks on your behalf. See [Codex hook trust](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks).

For process lifecycle, status observation and session identity, see the
[architecture's harness boundary](docs/architecture.md#harness-boundary).

## Dev loop

`pnpm build` builds every package. Linking the `garden` bin globally lets you start either instance with `garden --claude` or `garden --codex`. The command opens the selected console in a Chrome app window, or prints its URL when Chrome is unavailable.

For UI work, skip the build. Run `pnpm dev:sandbox:server` in one terminal and `pnpm dev:sandbox:web` in another, then open the URL vite prints. The sandbox is a second, fully isolated garden instance — its own port, tmux socket, app dir, and transcripts dir — so it runs concurrently with an installed `garden` without either one reaching the other's sessions or state. `dev:sandbox:server` runs the server from TypeScript source and writes no pid file, so `garden stop` will not reach it — Ctrl-C stops it. `dev:sandbox:web` serves the client with HMR and proxies the API routes and both WebSockets to the sandbox server, whichever port it's running on.

## Where to start

- `docs/architecture.md` — the layering, the design invariants, and how session state is sourced.
- `docs/README.md` — how the docs are organized.
