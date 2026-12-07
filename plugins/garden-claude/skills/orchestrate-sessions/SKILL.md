---
name: orchestrate-sessions
description: >-
  Run and oversee Claude Code sessions through garden's CLI — create a session
  in a directory, dispatch work to it, read its status, wind it down, and keep
  several running at once. Use for "create a garden session", "start a session
  in this repo", "list garden sessions", "what sessions are running", "kill a
  session", "resume a session", the bare CLI verbs (`garden new`, `garden ls`,
  `garden kill`, `garden resume`), and for anything spanning several sessions:
  "spin up sessions for these three issues", "check on the sessions I started",
  "is that one done yet", "wind these down". Reach for it before improvising a
  wait, sizing a message or a status report, or reading a session's status as
  done. Not for the garden server itself — "stop the server", "shut garden
  down", "restart the server", "uninstall garden" (`garden stop`, `garden uninstall`) name the server process, not a
  session. Composing and addressing a note to one named session belongs to
  `message-session`; waiting on a PR belongs to `watch-pr`.
---

# Orchestrating garden sessions

garden runs each Claude Code session as a tmux session behind a local server, and its CLI is the
control surface. `references/cli.md` carries the mechanics — subcommands, flags, output shapes,
exit codes, the `SessionState` fields, the `ls` filters — and this file is about using them
together.

The one thing to hold onto: **a garden session is a peer, not a subagent.** It has its own
context window, its own permission boundary, and its own user. You cannot await it, you do not
see its transcript by default, and it inherits nothing from you — not your permission mode, not
your model or effort. The permission mode is set by garden's server config (`permissionMode` in
`<appDir>/config.json`, read at server start; `GARDEN_APP_DIR` overrides the Claude default
`~/.garden-claude`): `bypassPermissions` passes the flag, while `default`
passes none, so the peer falls back to its own Claude Code settings. Either way it never comes from
you. The model and effort are whatever the local `claude` would use alone unless you pass `--model`
or `--effort` to `garden new`.

The second thing: **your context only grows.** Every brief you send and every report you receive
is re-read on each later turn for the rest of the run, and nothing already in the window gets
smaller. A peer's long report costs that peer once and costs you on every turn that follows. That
asymmetry is the reason behind most of what is below — detail belongs in the peers, the files and
the PRs, not in your window.

## Dispatch

`garden new <dir> --json` places the new peer under you as it spawns: the CLI reads your own
`GARDEN_SESSION_ID` and hands it to the server as the caller, which records the child's `parent`
as you — minting you a swarm on the first dispatch if you're top-level — so the
relationship lands in garden's own swarm data with no second call. Neither `id` nor `tmuxName` is
the address you send messages to — see "Two naming systems" below. The id exists before the peer
does, so a resolve that misses right after `new` means not-yet-started: retry before concluding
anything.

Leave `--model` and `--effort` off by default: which model and how much effort a piece of work
deserves is the user's cost-versus-quality call, and a bare `garden new` gives the peer what a
`claude` the user started themselves would get. Set them when the user named a model or effort for
the work, or the brief you are relaying pins one — and pass them again on `garden resume`, because
garden doesn't store them and a bare resume sends none.

Check `GARDEN_SESSION_ID` is set in your own environment before that first spawn — a session
started by an older garden, or never started by garden at all, has it unset. `garden new` still exits 0
and returns a normal `{id, tmuxName}` in that case, but records no parent: the peer lands in Solo,
untracked, and `garden adopt` on it exits 1 (`GARDEN_SESSION_ID is not set`), since that verb
reads the same variable from the caller. If it's unset, say so before dispatching rather than
spawning peers you can't later adopt — the user can group them by hand in the web console, or you
can be restarted from garden so a fresh session picks the variable up.

Reach for `garden adopt <id> --json` instead when the session already exists and wasn't spawned
under you — one a teammate started, or one that predates your own `GARDEN_SESSION_ID` — to place
it under you after the fact. Look up and retain its Garden `id` from `garden ls --json` before
adopting it into the run. Brief the peer like a fresh spawn and use that UUID for its
`<session-id>.md` file.

**Decide where new work goes when you assign it.** Reuse a session when the next task shares its
files and decisions and its current work has reached a stopping point; it
already holds the context a fresh peer would have to rebuild. Start a fresh one when the task needs
its own plan, or when it would leave the session running two pipelines at once, because two
pipelines in one session collide. A peer whose PR is ready but waiting on the user's merge decision is still mid-pipeline, so the
next task waits or goes elsewhere. Serial reuse is fine; this
is not one peer per PR. Reusing a peer means updating the task line that opens its member file.

**Ask for a report in the brief.** Tell the peer to message `<your session name>` when it
finishes, and immediately if blocked, with a pointer to the result, its state, and what it needs
from you. Spell your own name out; the peer cannot derive it. Without that contract a peer goes
silent on completion or returns the whole story. Include the run folder's absolute path too, and
point the brief at `run.md`'s `## Standing rules` so it carries only the task and its deltas: rules
retyped into each brief drift between copies, and a change becomes one edit plus a short relay. Tell
the peer its member file is `<its own $GARDEN_SESSION_ID>.md` — the id `garden new --json`
just returned. It opens with a line naming the peer's task and stays maintained at milestones
(see "Write the run down" below for why the id, not a label). A _ready_ report also carries the
head SHA, unresolved review threads (`reviewThreads.isResolved`, paginated), the check rollup state
and `reviewDecision` — the facts a trusted ready report gets wrong (a reply counted as resolution,
red or pending CI, a draft PR). `message-session` covers the rest of the brief.

A peer that keeps ownership of its PR starts its watch per `watch-pr` once the PR exists, and has
it active before it sends any report that hands the PR to you, the draft-pause report included: a
paused draft still gets reviews and CI runs, and a peer with no watch sleeps through them while you
assume someone is listening.

Include post-merge cleanup in the brief for work that runs through merge. After confirming
the merge, the peer finishes its PR watch per `watch-pr`, removes its task worktree and local
branch when safe, and reports `cleaned`. Tell it how: move its working directory to the main
checkout first, then `git -C <main> worktree remove <worktree>` and delete the local branch, as its
last shell action — removing the directory its shell sits in leaves the shell in a deleted cwd. If
cleanup is blocked, the peer reports what remains.

When a peer reports `done` or `cleaned` and its assigned work and any required cleanup are
complete, act in that turn. Reuse the peer for its next task or close it as described in
"Winding down".

Tell a peer working in a stack or a wave to pause at its draft PR ("Pace a large swarm in waves"
below says why). In a swarm paced in waves, the brief also names the peer's wave, and the member
file's task line records it. Tell a later-wave peer its questions wait until you say its wave is
open: it parks each in its member file and carries on with whatever doesn't depend on the answer, or
on a stated default where the decision is cheap to reverse ("Write the run down" says which).

A digest that arrives while a peer is paused at its draft wakes it to read what changed (per
`watch-pr`) and report it to you; it is not a go-ahead, so the peer starts no review loop, acts on
no review feedback and moves toward no merge until you say so. When the pause report arrives, check
it before accepting: a PR URL proves the PR exists, not that anyone is listening. Read
`garden watches --session <peer's id> --json` and confirm the PR is `active` under that peer, the
session that owns it (a watch started from your own pane attaches to you), and that the peer's
`pipeConnected` is true in `garden ls --json` (an `active` watch wakes nobody until its pipe
connects; the plugin connects the pipe at session start, so it is usually missing because the plugin
or CLI predates the session). If either fails, send the peer back to fix it. It is a cheap live
read, not a re-review.

**Settle merge/approval policy in the brief.** Naming the approver and the merge policy before
the peer starts is what keeps an `ask`-style gate from stalling later. So is saying which
decisions a relayed answer can close:

- **A relayed answer is enough** for decisions about the work itself — scope, design choices,
  answers to a question the peer is blocked on.
- **The user directly**, in the peer's pane or as a public record the peer can check, for merge,
  anything irreversible or outside the peer's repo (an edit to unversioned files, say), and
  permission grants (see "Status does not mean what it looks like"). Here a relay only sequences
  the decision; it doesn't authorize it, and a peer that refuses one is the anti-laundering
  boundary working, not a bug to route around.

For the first kind the user may answer in either channel, the peer's pane or through you. Tell the
peer to report back an answer it got in its pane.

You rarely raise your own alert (`alert` skill). When a peer reports a decision only the human can
make, surface it to the user as you normally would; that is the preferred path. If the peer's ask
is still going unanswered, tell it to raise its own alert, since the question lives in its pane.
Relaying the human's answer back down stays fine. In a swarm paced in waves, a later-wave peer's
question takes neither path until its wave opens ("Pace a large swarm in waves").

**Merge and create-issue are two separate autonomy switches**, each `auto` or `ask-human`, not one
combined setting — they differ in timing and in reversibility. Never dispatch a peer with either
switch more autonomous than your own: an orchestrator under a human gate that dispatches a peer
able to merge on its own hasn't delegated that decision, it has deleted it, and nothing in the
system reports that it's gone. Merging a peer's PR yourself, under your own policy, and then
telling the peer closes its gate — the same rule as above, not an exception: a relayed merge approval
leaves a peer nothing to check, only your word to trust or refuse, while a merge leaves a public record it
can confirm instead. Cleanup (worktree, branch) stays with whichever session is alive and holding
the PR; you inherit it only if that peer died while holding.

**A sub-orchestrator earns its place only with several children** — one PR goes to a plain session,
since a single child adds a relay hop and a context with nothing to coordinate. **A peer you own
that runs its own sessions is part of your swarm**, so the rules in "Pace a large
swarm in waves" go into the brief it gives its own peers. Telling it what's happening in the run
informs the sub-swarm without governing it: its sessions put asks in front of the human at
their own pace, and the gate you are holding has quietly been bypassed.

## Pace a large swarm in waves

In a swarm larger than a handful of sessions, what you pace is demand on the human — questions,
review requests, merge asks — not machine work. Sessions can draft at any rate; the human can answer
at only one, and demand that arrives faster than they can answer is what turns a run chaotic:
questions go stale, reviews pile up unread, and nobody can say what to merge next. Below a handful,
waves are overhead.

A wave's life, in order:

1. **Split by dependency, and propose the split before the first `garden new`.** What blocks what
   decides the waves. For example: a small enabling fix every branch needs, such as a CI repair, as
   a wave of its own; then foundations (libraries with no deployed surface); then the first
   deployed behaviour; then runtime and UI. That is one swarm's shape, not a template — yours may
   not have those layers. Put the split to your user before dispatching. They tune the gating —
   what blocks what, how much goes in a wave; you own the mechanics — membership, when a wave
   opens, bringing PRs up to date, loop release.
2. **Drafting is never gated; asks are.** Any wave's sessions may be dispatched and draft. Only an
   open wave's questions, review requests and merge asks reach the human, so everything they see is
   something they can act on now. A later-wave peer parks its questions in its member file
   ("Dispatch"), and they reach the human as one batch when its wave opens. Permission prompts are
   not held: one is a ten-second answer, the console shows `needs-approval` whatever you hold back,
   and a peer stalled on a prompt before its draft exists is drafting being gated.
3. **Each session pauses at its draft PR.** It runs ship-it through internal review, with its review
   loop named as usual, and stops before that loop starts to wait for your go-ahead. Everything
   past that point spends review rounds before anyone knows the wave fits together.
4. **Verify the wave.** Verified means sandbox-tested end to end — or, for library-only PRs, one
   integration branch carrying all of them that builds and tests green — with no further changes
   expected. Until then a downstream finding can still change an upstream PR. Verification spends
   scarce things besides the human's answers:
   - **The environment.** Before verifying, find what else writes to it — a main-branch pipeline,
     another session, another wave — and settle with your user how to keep it stable for the
     length of the run, since a write mid-run invalidates the result without saying so. Run one
     integration build at a time, with one session owning the slot: two builds sharing an
     environment test neither.
   - **Manual steps only the human can do**, such as a login valid for an hour, are demand like a
     question. Peers don't ask for them; each tells you what it is ready to run and how long it
     takes, and you batch those into one ask per window, so one login covers every run that needs
     it. That batched ask is the handoff the `alert` skill raises on the first ask.
5. **Release review-bot loops last, per PR, one or two at a time.** A PR's loop starts once its
   wave is verified, every PR it depends on has merged, and it has been brought up to date with the
   main branch. A loop that finishes before verification is redone when testing forces a change,
   and one that runs before its dependencies merge is redone when their review changes ripple into
   it. Ripple runs along dependencies, not waves, so the gate does too: a PR whose dependencies
   have merged doesn't wait on unrelated PRs, and the upper PR of a stack inside one wave waits for
   the lower one. One or two at a time keeps review traffic at the rate the human can read it.
   Which PR to bring up to date when is in "Trust the peer's pipeline".
6. **Hand PRs to the human as they become ready**, in the one merge-ordered list "Keep the traffic
   small" describes. With loops released per PR, PRs go ready one at a time, and a list kept current
   lets the human merge continuously instead of waiting for a whole wave.
7. **Open the next wave once this one's must-merge-first PRs have merged** — the hard blockers the
   next wave builds on, not every PR in it. Waiting on every merge idles the swarm on PRs nothing
   depends on. **At most two waves are open**: N waiting on the human's merges, N+1 in progress. A
   wave closes when every PR in it has merged, and only then may the wave after N+1 open. Two is the
   most demand the human can track at once: N+1's questions and reviews keep the swarm busy while
   they work through N's merges. A third open wave interleaves a third queue of asks with those two,
   and that is where they lose track of which ask belongs to what.

Pausing at the draft, verifying, and releasing loops along dependencies apply to any stack of PRs,
whatever the swarm size; only splitting into waves waits for a large swarm.

## Two naming systems

Garden displays the current Claude Code registry name as `sessionName`. You can pass that exact
name to `garden resume`, `garden kill`, or `garden adopt` for a one-off command. Keep the Garden
UUID for run members because a Claude name can change or be reused.

For native messaging, resolve the peer's current address through `message-session` every time.
A remembered address can belong to a different process after resume or rename.

`GARDEN_SESSION_ID` is garden's own identifier, not Claude Code's: the registry session id
`message-session`'s `resolve_session.sh` reads from `~/.claude/sessions/<pid>.json` is a separate
value. An in-pane `/clear` is believed (but unverified) to mint Claude Code a new registry session
id without changing garden's `GARDEN_SESSION_ID` — identify a session by the garden id, which
survives that.

When you report to your user, use the Claude Code name — that's what renders in the web console's
pane header, not the garden/tmux name. The web console never shows the id itself; for that, use
`garden ls` or `message-session`'s `resolve_session.sh`. The tmux name still answers a different
question: which pane to attach a terminal to, and — since `ListAgents` prints it beside each
session — which row is yours when two live sessions share a messaging name.

`status` is also two words: the script prints Claude Code's registry status (`idle`, `busy`,
`shell`), garden's column is derived from hooks (the table below). Different sources, different
questions.

Your user reads reports across many sessions and PRs, so name each session with what it works on —
"session `garden-d0` for PR #245", not "the session for #245" — and say whether a number is a PR or
an issue, since the two share one sequence. Once the run spans more than one repo, write `<repo>#N`
(`garden#245`): a bare number could belong to either. That is the user-facing form; notes between
sessions keep `message-session`'s `owner/repo#N`.

## Write the run down

Context windows are the one place run state does not survive: yours fills up, a peer dies, an
address changes on resume, and what you knew goes with it. So keep it on disk — a run folder,
`.orchestration/<run>/` in the repo you are orchestrating from. Add it to `.git/info/exclude` with
a trailing slash so the whole tree is excluded, where the repo doesn't already ignore it. Give
peers the folder's **absolute** path in the brief: the same relative path in a peer's worktree is
missing or a different run's folder.

Every file in the folder has exactly one writer, and anyone in the run may read anything in it —
that one-writer rule is what makes free reading safe with no locking, since no two sessions ever
race to update the same bytes.

`run.md` is yours alone, and the only state file you keep for the run: a second status note goes stale at every
compaction. It holds only what no other system holds — the standing rules and three short sections:

```markdown
# settings-ui — started 2026-09-21

## Standing rules

merge: ask-human (approver: <name>) · create-issue: auto · swarm: 6f1c9e2a-3b7d-4c58-9a0e-2d4f8b1c7e35

- merge main in, never rebase

## Roster

- PR #170 → session `6f1c9e2a` (garden-c1) → paused at draft, awaiting your go
- issue #160 → session `3b7d4c58` (garden-e2) → loop not yet released

## Blocked

- session `garden-c1` for issue #160 — waiting on user: which launch commands to list (asked, unanswered)
- session `garden-e2` for issue #159 — user answered "SSM, not env"; peer not yet told
- wave 2 (issues #161, #162) — opens when PR #170 merges

## Decisions

- user: settings read path is client-only, no server proxy (superseded by: proxy through the server)
- user: proxy through the server after all (CORS blocked the direct read)
- default, awaiting user: settings cache TTL 60s (cheap to change; PR #171 records it)
```

`swarm` is your own `swarmId` from `garden ls`, and only a top-level session has one: if you are
top-level, dispatching your first peer mints you one (see "Dispatch" above), so it's there to record
by the time you write the swarm line. A child shows `parent` set and no `swarmId`, which is the normal shape, not a
failed attach. Find its swarm by following `parent` up, or with `garden ls --json --swarm <id>`.

The roster says who owns what and which of your gates (paused at draft, a merge ask) it waits at,
so it changes only on your own actions and copies no pipeline state. A row goes when its work
merges or its session is wound down. Blocked says what event unblocks it.

Blocked records the event that unblocks, not a status — "waiting on your user", "answered but
the peer hasn't been told" and "peer has it and is working" look alike in a status field and need
three different things from you — and the entry goes when the event fires. A wave not yet
open is a Blocked entry like any other, its event the merge of all its blockers.

When a blocker merges, release the work it was blocking right away, even while your user is away:
tell the peers still drafting on it, in whatever wave, so they keep drafting on what landed. A peer
already paused at its draft PR is in the merge queue, so it is brought up to date only when its
loop or merge comes up next ("Trust the peer's pipeline" says why). That is machine work, so it
needs no one's say-so and keeps the swarm moving. Releasing work is not opening a wave. The wave
opens only when its last blocker has merged and the two-wave limit allows, because opening it puts
its asks in front of your user.

A decision that comes up while your user is away, or for a wave not yet open, is sorted by what it
costs to reverse, and that call is yours. One that is cheap to reverse proceeds on a stated
default: the peer records the choice and its cost in its PR, you log it under Decisions as awaiting
confirmation, and your user later gets it as "confirm or overrule". They still make the decision,
with the work already done on the likelier branch. One that is costly to reverse — a contract,
anything deployed or outward-facing — goes under Blocked as waiting on your user, because
proceeding would make the decision for them.

Decisions are appended with who made them and on what, since a reversal and its reason are things
nothing else on disk holds. The one edit is marking a reversed decision's old line "superseded by
…", so a reader after compaction doesn't scan forward to learn it no longer stands.

Everything else has an authoritative home: `garden ls` owns cwd, branch, liveness and status; git
owns commits and worktrees; GitHub owns PR, CI and review state. A copy here can only go wrong —
a green CI line is about a commit, not a time, so it is stale the moment a peer pushes however
recently you wrote it. Point at plans, PRs and commits, and when the file disagrees with those
sources, they win. `run.md` is authoritative only for intent, decisions and who owns what.

Write to it on an assignment, a change at one of your gates, a block or unblock, a decision or a
standing-rule change, and not otherwise: that keeps it small
enough that updating it never becomes a task of its own, and means a change to it says
something. It follows that the file is only as current as your last write — a head start for a
session picking the run up, not live status.

`<session-id>.md` belongs to one member and no one else writes it, named for the member's own
`$GARDEN_SESSION_ID`. garden mints one UUID at creation for both Claude's `--session-id` and
`GARDEN_SESSION_ID`, and `resumeSession` relaunches a killed session with `--resume <that id>`. So
the id outlives a kill-then-resume and the `/clear`-driven identity change "Two naming systems"
above describes, where the tmux name and the messaging name do not. You already have it — from
`garden new --json`'s `id` field or `garden ls --json` before adoption — so there's
nothing to assign or check for collisions. Open the file with a line naming the member's task, so
a folder of ids stays readable. It's a short snapshot of that member's goal, decisions, state, and
next step — updated at milestones (assignment accepted, a material decision, a blocker,
completion), not every turn.

After a compaction, reread `run.md` and every member's file before acting — they're the head start
that survived what your own context didn't.

## Keep the traffic small

`message-session` owns address resolution and note sizing. Load it before your first message of
the run, and **put it in the standing rules**: every peer then loads it before it reports back, because a
peer's five-page report costs you what your five-page brief cost it, and a peer that never read
the skill has no reason to know that.

Reports up to your user follow the same shape for a different reason: they can open any peer's
pane themselves, and they will ask when they want more. So carry the major issues and decisions —
blocked, merged, needs you — and leave the rest. Re-narrating a peer's report pays for that report
a second time and tells your user something they could already see.

In a swarm paced in waves ("Pace a large swarm in waves"), demand reaches your user in two
shapes. When a wave opens, the questions its peers parked go as one message, numbered — one
context switch rather than one per peer. After that, PRs reach them through one list in merge
order, kept current and restated whenever it changes: each PR with what it waits on, then a
separate list of what only they can do — merges, manual steps, defaults to confirm, decisions left
to them — with questions numbered. One list means the latest message is always the whole picture,
merge order is the order they will act in, and numbered questions come back answered by number
instead of ambiguously.

## Trust the peer's pipeline

A peer running its own pipeline has already had a review stage, and output it pasted from a
command in the same checkout you would verify from is evidence: re-running its greps re-proves
what it proved, and lands the output in your window twice. Verify before a merge or a deletion, on
a major decision, when your user asks, or when that peer has been wrong more than once — and
dispatch a subagent so the evidence doesn't land in your window. "Ready to merge" is live GitHub
state that changes after the peer wrote it, so before telling your user, read it there yourself and confirm
the owning session is alive (`garden ls`) and still watching the PR (the same two reads as the draft-pause
check in "Dispatch"): a cheap read, not a re-review. A
recommendation out of proportion to the finding behind it is a decision, not a report: put it to
your user.

You are not the reviewer. Don't add code-shape requirements to a "go" or reopen a pipeline past
its stop condition; review from here only for a reason you can state, and keep it targeted. The
gate you hold is merge.

The exception is a follow-up edit you relay on an existing PR, which does reopen the pipeline, so
say whether it is small or large. **Small** means the outcome is settled, the code location is
known, and it changes no contract, security boundary or data invariant: the peer makes it with no
review round, because reviewing a decided, located change can only re-litigate the decision. Line
count isn't the test. The label is your read without the code, so a peer that finds the edit does
touch a contract or invariant says so and runs rounds; the peer's judgment stays the control here.
**Large** edits run the normal pipeline rounds. When several PRs update together, such as syncing a
stack, tell each peer to batch: say when the batch ends and review the final heads once, since each
intermediate head is superseded before anyone merges it. In a queue of PRs waiting to merge, bring
up to date only the one that merges, or has its loop released, next: every merge moves the base
again, so updating the whole queue after each one redoes the same work once per merge ahead of it. A push
to an approved PR usually dismisses its approval, while the host's "update branch" (a conflict-free
merge of the base) may keep it; that is repo policy to check, not a constant.

## Wait on reports, never by polling

The brief's report contract is how you wait: a peer messages you when it finishes or blocks, and
that message carries the substance. A subscription adds a signal a report can't, and only for a
peer whose next idle or exit means something.

A subscription buys one notice, delivered when that session next ends a turn with nothing queued
— the same moment that sets `status` to `waiting` — or exits, which sets it to `null` instead.
`SendMessage({to: "<name>", notify_when_idle: true})` with `message` omitted subscribes without
delivering anything; include one to do both at once. Properties that decide when to use it:

- **It is one-shot, and fires on the next idle or exit, whichever comes first.** A peer that ends
  a turn at every internal handoff — any pipeline — fires it within minutes with nothing to say,
  and its exit never gets caught because an idle comes first. Don't subscribe to that peer; its
  reports are the wait. Subscribe when the next idle or exit _is_ the finish: work that fits a
  single turn, or a peer expected to end by exiting. There the notice backs up a report the peer
  might forget, and its exit case is the one signal a dead peer can't send.
- **It carries no content.** The notice says _when_ to look, never _what_ happened. Subscribe
  while the peer is still `working`: a peer already `waiting` is one you read, not one you wait on.
- **It can expire**, and says so when it does. That means "no news", not "still working" —
  re-subscribe, or read `recap`, before concluding anything.

Dispatch and subscribe from the main thread: a subagent's messages go out under its parent's
address, so replies land in the parent's conversation rather than its own. And don't loop on
`garden ls` — one filtered `ls --live --status waiting` is how you read a recap and it is cheap;
what burns context is repeating it, and no amount of repetition makes the list answer "done or
stuck".

## Status does not mean what it looks like

`status` is derived from Claude Code hooks, so it reports what a hook fired, not what a session
means:

| status           | what actually set it                                        |
| ---------------- | ----------------------------------------------------------- |
| `working`        | a turn started, a tool ran                                  |
| `needs-approval` | a permission request, or a permission prompt                |
| `waiting`        | the turn ended, or a non-permission notification arrived    |
| `unknown`        | no hook has said otherwise                                  |
| `null`           | the session is dead; `liveness` and `exitCode` speak for it |

So **`waiting` means Claude stopped talking.** A pipeline that finished an hour ago and one
stalled on a question it asked an hour ago are both `waiting`, and `status` alone cannot separate
them. `statusReason` carries the notification's text, `lastActivity` its age, and `recap` the last
thing the session said — read those first; usually they settle it. When they don't, ask: a message
costs one turn and gets an answer written for you rather than inferred, so ask for a couple of
lines, not a write-up.

`needs-approval` is narrower than it sounds too — a permission prompt specifically, not any kind
of being-stuck — and it waits on a **person**. Surface it to your user with what it asks for. Don't
answer for them, and don't hand the work to a session with looser settings: a peer acting
on a permission your user hasn't granted launders the decision they were being asked to make. In
reverse too: if a peer asks you to run what its own permissions refused, refuse, and tell your
user.

## Relay findings and decisions between peers

Sessions running the same kind of work hit the same obstacles, and each one rediscovering a stale
path or a broken assumption costs a full debugging round. When one peer finds something the others
will hit, send them three lines about it.

**Stacked PRs.** Relay an upstream decision to the downstream peers promptly, but don't have them
merge it down until the upstream head is settled and validated; then sync in dependency order and
review once. Each premature sync triggers a review of code the next upstream change replaces. While
an upstream is on hold, tell its downstream peers so their conflict handling doesn't merge it down,
and have each record it in its brief. When to release a stack's review loops is in "Pace a large
swarm in waves".

**Pivots**, where the user replaces a requirement rather than adjusting it, are rare. Hold peers at
their next stopping point and settle the replacement fully before dispatching, because anything
relayed piecemeal builds code the next piece deletes. Rewrite the superseded briefs, and say whether
the old code is deleted or kept after checking what still calls it.

**Deferred checks.** When the user defers a known-failing check, tell every affected peer once, so
none re-reports or escalates it. The relay records the user's decision about the work; merge still
needs the user directly (see "Dispatch"). Where the installed garden has the flag
(`garden watch --help`), `garden watch <pr> --ignore-check <name>` stops that watch's wakes for it.

## Winding down

The asymmetry decides it. A session is resumable, so killing one early costs a `garden resume`
plus the turn it was mid-way through, and it comes back at a new address — re-resolve after every
resume. An unanswered gate stalls indefinitely and nothing will tell you. So kill on evidence,
not on ceremony: a peer that reported done is evidence, once you've decided not to reuse it, and so is your user
saying kill it. Only
when nothing has reported and the status is ambiguous do you read `recap` or ask.

Kill only by full garden id, and only an id that appears in the list of your children:
`garden ls --json | jq -r --arg me "$GARDEN_SESSION_ID" '.[] | select(.parent==$me) | .id'`. A
session not in it is not yours to kill — ask your user. The garden/tmux name and the messaging name
differ only by a suffix, so a name picks the wrong session easily, and a mis-kill is silent: its
owner is never told.

Winding down a peer leaves the run folder in place: other members still need their files, and a
peer mid-write to its own has no way to know it just disappeared. Remove `.orchestration/<run>/`
only once every member is wound down and you are ending your own run too — with the whole swarm
gone, nothing left will read the folder or clean it up.
