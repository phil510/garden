# Garden

Runbook for Claude Code and Codex sessions working in this repo. Read this first; load other docs on demand.

## About this project

garden is a local web console for running many Claude Code or Codex sessions at once across many repos and worktrees. Each instance runs one harness. tmux owns its processes; garden is a viewport and control surface over them — it never becomes the thing keeping a session alive.

`docs/architecture.md` is canonical for where code goes — the layering, the dependency rules between layers, the state projection at the centre of the server — and for the design invariants and rejected alternatives behind them. Read it before writing server or web code, not only when a task is explicitly about structure. Its boundaries are enforced by scoped `no-restricted-imports` rules, so crossing one fails `pnpm lint` instead of starting a design conversation — when that happens, the layering is what's wrong, not the lint config. Planned and in-flight work lives in GitHub issues.

## Environment and tests

Node 22 (`.nvmrc`) and pnpm 10 via corepack. `.npmrc` pins the public registry on purpose, so a user-level CodeArtifact config can't capture installs here — leave it alone.

`package.json` holds the script roster. `pnpm validate` (typecheck, lint, format check, unit tests) is the gate worth running before pushing; lefthook runs the same set pre-commit, and CI adds a build.

Tests come in two tiers, and the split matters: `pnpm test` is the unit tier only. The integration tier is `pnpm test:integration`, it drives real tmux, and it needs tmux installed locally — which is why pre-commit skips it and CI runs it as its own job. A clean commit is a good signal, not a guarantee. `docs/testing.md` is canonical for how to write either tier.

Plugin test files, suite labels and temporary-directory prefixes identify their harness:
use `claude-*` or `codex-*`, keeping unqualified names for shared checks. Keep compaction
suites named for compaction and fixtures with their harness; only shared filesystem helpers
belong in shared support modules. Tests and fixtures stay outside the shipped plugin packages.

A concurrent sandbox needs its own port, tmux socket and app dir — see `docs/testing.md` for the `GARDEN_SANDBOX_*` variable names.

## Conventions

- Doc filenames: `YYYY-MM-DD-<kebab-slug>.md`. The date is the day the doc lands, not a target date.
- Branch names: `<type>/<issue-number>-<slug>` — type is one of `feat|fix|chore|docs`, chosen from the nature of the change; the number is the GitHub issue. **This is a GitHub issue number, not an Extend `XAD-####` ticket ID.**
- Commit messages: descriptive sentences, in logical chunks that each stand on their own. No conventional-commits prefixes (`feat:`, `fix:`, etc.).
- PRs follow `.github/pull_request_template.md` and include `Closes #N`.
- Garden PRs have no external review bot. Set ship-it’s `Review loop` to `none`.
- The plugins live in `plugins/garden-claude/` and `plugins/garden-codex/`. Read each package
  README for its manifest and update behavior, and `plugins/maintaining.md` for parity review.
  Keep outer manifests versionless. Claude marketplace entries omit `description`; the native
  Codex catalog includes it. Both plugin manifests retain their own descriptions.
- A diff that reads fine can still render wrong, so a UI-visible change (anything that alters what
  the browser renders) needs before/after screenshots captured with the `garden-sandbox` skill.
  Embed them in the PR's `## Visual evidence` section with `gh pr create` or `gh pr edit` and
  `--attach`. Check that the PR body contains the uploaded image URLs and report any capture or
  upload blocker there. See [GitHub CLI attachment docs](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli).
- Stay inside the scope of the issue. Work you find outside it gets surfaced, not silently
  absorbed — but surfacing is not the same as deferring. When what you found is in the code you
  are already changing, the default is to fix it now: you have the context loaded and the reviewer
  has the diff in front of them, where a follow-up issue costs someone a fresh page-in to change
  three lines. "Ready except for one thing" is the phrase to distrust — it means the PR isn't
  ready, not that the thing needs an issue.
- File it for later when the work is genuinely separate: another subsystem, or a change that needs
  its own design conversation. Among those, loudness decides what may wait. Something that errors
  in your face will be found again, so deferring it is cheap; something that fails quietly will
  not be, and an issue is where it goes to be forgotten.
- Between those two, ask. "Fix it here or file it?" is one line, and whoever is reviewing usually
  knows immediately. With nobody to ask, fix it and say so in the PR body — a reviewer can undo a
  fix they see, not a decision they never heard.

## Issues and priorities

Use `gh` for issues and PRs. Search for existing work first. Follow `.github/ISSUE_TEMPLATE/` even from the CLI, pairing one title prefix (`[epic]`, `[task]` or `[bug]`) with its matching `type:epic`, `type:task` or `type:bug` label.

Give every task and bug one native GitHub parent. Link it as a sub-issue, then verify the parent on GitHub. Prefer an open delivery epic whose outcome includes the work. Otherwise use a `standing` epic — **Bugs** for defects, **Maintenance and technical debt** for internal work, or **Other enhancements** for features and ideas. When an enhancement splits into independently shippable pieces, promote it to a delivery epic and file the pieces underneath.

Give each task and bug exactly one priority based on impact and urgency. Leave epics unprioritized.

- `priority:critical` — interrupt current work.
- `priority:high` — pick up next. Keep this shortlist small.
- `priority:medium` — normal backlog work (default).
- `priority:low` — revisit when there's a reason.

When choosing work, check critical first, then `gh issue list --label priority:high`. Check dependencies and open PRs before starting. When a child closes, check whether the delivery epic has met its goal and close it if so. Standing epics stay open even when empty.

## Docs

`docs/README.md` indexes the living docs. Go straight to a ticket for straightforward work. When a design needs discussion, agree on a local spec first, then put the decisions and acceptance criteria in the tickets so another checkout can implement them. Consult the spec for extra context when useful. Specs and plans stay local.
