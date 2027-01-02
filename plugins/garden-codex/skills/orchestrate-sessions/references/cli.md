# garden CLI reference

The session-lifecycle subcommands and the PR-watch subcommands, read through `--json` rather than
the human-readable text the CLI prints by default. From a shell outside a garden session, select the
Codex instance with `garden --codex <subcommand>`; inside a Codex session the inherited `GARDEN_*`
environment already does.

## Precondition

A garden server must already be running locally. If it isn't, every subcommand below fails the
same way: exit 1, with stderr

```
garden: garden server is not running at http://127.0.0.1:<port>/…
```

When a subcommand fails, check stderr for this line first. `garden` starts the server.

## Exit-code branching

Every subcommand except `garden resolve` resolves to exactly exit 0 (success) or exit 1 (failure) —
there is no differentiated code for not-found vs. server-down vs. any other failure. Branch on that
split alone ("Resolve a session" below lists that command's codes):

- **Exit 0:** parse stdout as JSON (with `--json`) and use the result.
- **Nonzero exit:** relay the `garden: <message>` line from stderr to the user verbatim. Do not
  pattern-match or parse the stderr text to decide what went wrong — the CLI doesn't expose
  finer-grained failure information than "it failed," so there is nothing more precise to
  extract.

## Create a session

```
garden new <dir> [--model <model>] [--effort <level>] --json
```

`<dir>` is the only positional argument — there is no flag for repo, branch, or stage preset.
`--model` takes a Codex model name (a Claude alias such as `opus` is rejected) and is passed to
`codex` as its own `--model`. `--effort` takes `low`, `medium`, `high` or `xhigh` (`max` is
rejected) and is passed as `model_reasoning_effort`. Each is optional on its own. An empty or
unknown value exits 1 with a usage error before anything spawns. Output:

```json
{ "id": "...", "tmuxName": "..." }
```

Permission mode comes from `permissionMode` in `<appDir>/config.json` (`GARDEN_APP_DIR`, or
`~/.garden-codex` by default): `default` (the shipped
value) passes no flag, so the peer's own Codex settings decide; `bypassPermissions` passes Codex's
bypass-approvals-and-sandbox flag. Check the `codex` process's flags to see which is in effect.
Without `--model` or `--effort` the session gets whatever the local `codex` would use on its own.
`GARDEN_CODEX_COMMAND` pins the whole command server-wide.

## List sessions

```
garden ls --json
garden ls --json --live --status working
garden ls --json --since-days 30 --max-recap-chars 2000
```

Output is a **bare array** of `SessionState` objects — not `{"sessions": [...]}`. Each object:

| field          | meaning                                                                               |
| -------------- | ------------------------------------------------------------------------------------- |
| `id`           | Garden UUID, the permanent identifier; store this one                                 |
| `sessionName`  | current Codex session name, or `null`                                                 |
| `cwd`          | working directory the session was created in                                          |
| `repoRoot`     | git repo root, or `null` if not in a repo                                             |
| `branch`       | checked-out branch, or `null`                                                         |
| `title`        | display title, or `null`                                                              |
| `recap`        | last recap text, or `null`                                                            |
| `liveness`     | `"live"` or `"dead"`                                                                  |
| `status`       | `"working"` \| `"needs-approval"` \| `"waiting"` \| `"unknown"`, or `null` while dead |
| `statusReason` | free-text elaboration on `status`, or `null`                                          |
| `exitCode`     | process exit code once dead, or `null` while live                                     |
| `tmuxName`     | tmux session name, the short handle for a session (`garden-3`), or `null`             |
| `lastActivity` | epoch ms of the last timestamped transcript line                                      |
| `parent`       | id of the session this one was spawned/adopted under, absent if it has none           |
| `swarmId`      | id of the swarm this session is a top-level member of, absent if it has none          |

A session has at most one of `parent`/`swarmId` — never both. An absent key reads as `null`
through jq's `.parent` or `.swarmId`, so `null` there means "none", not a failed lookup. To find
the swarm a descendant belongs to, walk `parent` up to a top-level ancestor's `swarmId`, or filter
server-side with `--swarm` below.

### Filters

Ask for the subset you want instead of fetching everything and filtering client-side:

| flag                    | effect                                                   |
| ----------------------- | -------------------------------------------------------- |
| `--live`                | live sessions only                                       |
| `--status <status>`     | one of `working`, `waiting`, `needs-approval`, `unknown` |
| `--since-days <n>`      | drop dead sessions idle longer than `n` days             |
| `--max-recap-chars <n>` | keep only the last `n` characters of each `recap`        |
| `--swarm <id>`          | only sessions belonging to that swarm                    |

The since-days/max-recap-chars pair have defaults, so an unfiltered `ls` is already bounded; pass
them explicitly only to widen the window for a specific search. Widening can't bring
back a dead session that garden has dropped, normally 30 days after its last activity; `resolve` and
`resume` can't find it either.

`--swarm <id>` keeps every session under that swarm — top-level members and their
descendants — resolved before the since-days/live/status trimming above is applied. A live
descendant of a dead orchestrator old enough to be dropped by the default 7-day window still
appears under `--swarm`, even though that orchestrator itself does not.

## Target a session

`<session>` is a tmux name, a full Garden UUID, or an exact current `sessionName`, for `resolve`,
`send`, `kill`, `resume`, `adopt` and `--session`. Matching is exact. A target that fits more than
one session is refused with the candidates and their UUIDs on stderr. Keep the UUID for peers you
track.

## Resolve a session

```
garden resolve <session> [--json]
```

Says which session a target names and how to message it right now; plain output prints the `garden
send` command to use. `--json` outputs `{ "id", "tmuxName", "cwd", "status", "delivery" }`, where
`delivery` is `{ "type": "garden-send" }` or `{ "type": "unreachable", "reason": "..." }`.

| exit | meaning                                                                   |
| ---- | ------------------------------------------------------------------------- |
| 0    | found and reachable                                                       |
| 2    | not found                                                                 |
| 3    | ambiguous; the candidates are on stderr                                   |
| 4    | found but unreachable; the reason is on stderr, and `--json` still prints |
| 1    | anything else, such as the server not running                             |

## Kill a session

```
garden kill <session> [--force] --json
```

Output: `{ "ok": true }`.

From inside a garden session, killing a session that isn't the caller's child is refused.
`--force` overrides the refusal; ask the user before using it.

## Resume a session

```
garden resume <session> [--model <model>] [--effort <level>] --json
```

Output: `{ "id": "...", "tmuxName": "..." }` — same shape as create. The session id survives;
the tmux name may not.

If the session's directory is gone, it resumes in the repo's main checkout: a warning on stderr names
both directories, and the JSON carries them as `cwdFallback`. If garden can't find that checkout, the
resume fails and names the missing directory.

`--model` and `--effort` take the same values as on create and are validated the same way. garden
stores neither, so pass them again on each resume that should keep them.

## Adopt a session

```
garden adopt <session> --json
```

Sets the target's `parent` to the calling session. Requires `GARDEN_SESSION_ID` in the calling
session's own environment — unset, this fails with exit 1 and `garden: GARDEN_SESSION_ID is not
set` on stderr, and moves nothing. An adopt that would create a cycle is rejected the same way
every other failure is: exit 1, `garden: <message>` on stderr. Output: `{ "ok": true }`.

## Raise an alert

```
garden alert "<text>"
garden alert clear
```

Raises the calling session's single alert, shown to the human in garden. The text is free-form and
may span lines. A second call replaces the alert rather than appending, so pass the full current
ask each time. `clear` removes it. Both act only on the caller, identified by `GARDEN_SESSION_ID`;
there is no `--session`. Outside a garden session they exit 1 with an error on stderr. See the
`alert` skill for when to raise one.

## Watch a PR

```
garden watch <pr> [--repo <owner/name>] [--on <kinds>] [--ignore-check <name>]... [--unignore-check <name>]... [--session <session>] --json
garden unwatch <pr> [--repo <owner/name>] [--session <session>] --json
garden unwatch --all [--session <session>] --json
garden watches [--session <session>] --json
garden digest <id> --json
```

A watch ties a PR to a session; its digests arrive in that session through the session's event
forwarder (see the `watch-pr` skill for when to start, react to and stop one). `--session` defaults to the
caller's own `GARDEN_SESSION_ID`; with neither, the command fails with `garden: GARDEN_SESSION_ID
is not set`. `<pr>` is a PR number. `--repo` defaults to the `origin` of the session's working
directory and is required when that has no GitHub remote.

`--on` takes a comma-separated list from `review`, `comment`, `checks`, `checks:all`,
`checks:finished`, `conflict` and `closed`. The default is `review,comment,checks,conflict,closed`.
`checks:all` also reports passing checks and implies `checks`. `checks:finished` reports once when
every check on the head is done, when none appeared after 10 minutes, or when some are still pending
after 30; the digest's JSON then has `checksOutcome`. `closed` is always on. A server that doesn't
know a kind rejects the call. Re-adding a watch for the same session, repo and PR changes only what
the call passes: `--on` replaces the kinds, otherwise they are kept.

`--ignore-check` (repeatable) mutes a check run name or commit status context so it never
contributes to a digest, passing or failing; `--unignore-check` lifts it. Names match exactly,
case-sensitively, with no globs. Without either flag the existing ignores are kept, and a name in
both lists in one call is unignored. The `watch-pr` skill covers when to ignore a check.

`watch` outputs `{ "watch": { "repo", "pr", "kinds", "ignoredChecks", "pendingDigest", "status", "errorReason"? } }`;
`watches` outputs `{ "watches": [...] }` of the same objects, where `status` is `active`, `error` or
`closed`, `pendingDigest` is true while a digest waits to be delivered, and `errorReason` says why
when `status` is `error` (the plain listing omits it; use `--json`). The plain listing appends
` ignoring: <names>` joined by commas, so a name containing a comma is ambiguous there; `--json`
is the reliable form. `unwatch` outputs
`{ "ok": true }`. Without `--repo`, `unwatch` matches the PR among the session's own watches and
fails if the number is watched in more than one repo.

`digest <id>` takes the id from a digest line (`#241 owner/name: [digest <id>] ...`) and needs no
`--session`. It outputs `{ "digest": DigestDetail }`, typed in `packages/shared`: `id`, `repo`, `pr`,
`line`, `createdAt`, `replaces` (the digest this one superseded, whose items it includes), `atMint`
(head sha, mergeable), `closed`, and `items` (reviews, issue comments, review comments, check runs,
statuses, conflicts) as ids, authors, states and times, never PR content. Digests are kept 7 days
from mint, newest 20 per watch; an expired or unknown id exits 1.

## Events pipe

```
garden events --follow --forward-to-session
```

Codex does not run the plugin's monitor, so the session starts this itself as one owned
long-running task (see the `watch-pr` skill). It forwards each digest into the session's own
conversation through the same delivery route as `garden send`, acknowledging a digest only after
it is enqueued, reconnects on its own, and exits 1 outside a Codex garden session. Plain
`garden events --follow` prints one digest line per event on stdout and acknowledges before any
consumer has the line, so do not pipe it into `garden send`.
