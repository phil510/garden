# Spawn details

Each worker role is an agent definition shipped in this plugin, spawned as
`garden-claude:ship-it-<role>` (Contract § Names). Its body opens by reading
`${SKILLDIR}/references/worker-protocol.md`, then its own role content. The orchestrator does
**not** copy either into `.ship-it/<branch>/` and does **not** rewrite them per pipeline.

Every worker is spawned via the `Agent` tool as a teammate of the pipeline team, and **reads its
own agent definition and `worker-protocol.md` in its own context.** The orchestrator hands it a
thin opener; that content never enters orchestrator context. **You never read worker agent
definitions or `worker-protocol.md` yourself** — peeking at one is several thousand tokens of leak
for information the worker already has.

## Spawn shape

The team forms implicitly on the first named spawn — there is no `TeamCreate` step. Then per
worker:

```
Agent(
  name:          <role><n>-<key>,           # Contract § Names, e.g. reviewer2-feat-42-dark-mode
  subagent_type: garden-claude:ship-it-<role>,     # e.g. garden-claude:ship-it-reviewer
  model:         <omit, or override>,       # omit to use the agent's frontmatter default
  prompt:        <thin opener>,
)
```

The role lives in the agent type, not the opener; the opener's "You are the <role> for …" line is a
restatement for the worker's benefit, not the routing mechanism. The bare `ship-it-<role>` form is
wrong here: a plugin's agents resolve only under the plugin's namespace, and a bare name can match
a personal agent of the same name instead.

- **Model.** Every agent's frontmatter declares `sonnet`, which fits the small and medium PRs
  ship-it targets, so a normal spawn omits `model:`. Override on your own reading of the task, not
  only when the user asks: `opus` for an implementer or reviewer facing dense logic, concurrency, or
  security-relevant paths, or for an implementer whose brief leaves real design to do. The
  implementer keeps the model it was spawned with for every fix round, so decide at the start. The
  `model` param takes precedence over the frontmatter.
- **`name`** addresses the worker for `SendMessage` and `TaskStop`. After a restart use its resume
  key instead, since the name may no longer resolve. This is the orchestrator naming _its_
  teammates; workers fan out to anonymous `Explore` and review subagents, which need no name.

## Naming and the live-worker ledger

The orchestrator keeps a **live-worker ledger** for each pipeline in `${SHIPITDIR}/workers.log`
(Contract § Ownership). Append right after the spawn returns, before anything else: a worker the
file doesn't name can't be reached after a restart.

```bash
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ) open <worker name> <resume key> $GARDEN_SESSION_ID" >> "${SHIPITDIR}/workers.log"
```

Append the same line with `closed` or `uncertain` when the worker is stopped or ends. Whether an
open worker is working, idle, or waiting on an escalation comes from its last report and its native
status, so the file doesn't record it.

- **Counter per role, incremented on every spawn, decoupled from the round tag.** Reviewers get one
  per spawn — per internal round and per digest, interleaved, always the next integer; the round
  number lives in the opener. Waking a worker keeps its name, so there is a second implementer or
  review loop only when the first is gone.
- **Never reuse a name.** A fresh spawn always takes the next counter value, so a name always means
  one worker.
- **A reviewer that reported done is finished.** The orchestrator never messages it again — its
  successor may already hold the pen — and stops it (§ Stopping a worker).
- **An implementer that reported done is idle.** It gave up the pen but keeps its context, and is
  woken for every later fix round (§ Waking the implementer).
- **A worker waiting on an escalation is not finished.** It still holds the pen and is the
  decision's target: message it under its full name, and never stop it while the decision is
  pending.

### Wake, don't duplicate

Before any fresh spawn of a role, consult the ledger. If a worker of that role is live — the idle
implementer, one waiting on an escalation, or the review loop between rounds — **wake it with
`SendMessage`; don't spawn a second one beside it.** The defect to avoid is two workers of one role
alive at once, both believing they hold the pen.

A woken worker that doesn't answer — an idle notification with no report — is silent, not gone. It
may still write, so page the user rather than spawning a replacement beside it. A fresh spawn is
right only when no live worker of that role is left: the previous one was stopped, it
`teammate-terminated`, or it didn't answer after a restart and was ruled out (SKILL.md § Resume).

### Waking the implementer

A fix round is a message carrying the same variables a fresh fix-round opener would, minus the paths
it already has, plus any diagnosis you want to steer it with:

```
Fix round 2. You are in fix-round mode — follow that section.
${REVIEW_FILE} = /abs/path/to/worktree/.ship-it/feat/foo/review-round-2.md
${PR_URL}      = https://github.com/org/repo/pull/123
<diagnosis, if any>
```

Send it only when no other worker holds the pen. If the implementer is gone, spawn the next-numbered
one in `fix-round` mode with the full opener below.

### Thin opener

About five lines, carrying only what the agent definition can't know:

- the stage, round, or mode tag (`initial`, `fix-round 2`, `external classification`);
- the values for the variables the Contract's opener table lists for the role — absolute paths
  spelled out in full, since there is no `envsubst`, no shell export, and no expansion at spawn;
- for dual-mode roles, the mode: _"You are in `fix-round` mode — follow that section."_ Mode
  sections are the only branching primitive in the agent definitions.

Example (a replacement implementer, on an internal review file):

```
You are the implementer for feat/foo, in fix-round mode, round 2.
${SKILLDIR}    = /abs/path/to/plugin/skills/ship-it
${WORKTREE}    = /abs/path/to/worktree
${SHIPITDIR}   = /abs/path/to/worktree/.ship-it/feat/foo
${WORKFLOW}    = /abs/path/to/worktree/.ship-it/feat/foo/workflow.md
${REVIEW_FILE} = /abs/path/to/worktree/.ship-it/feat/foo/review-round-2.md
${PR_URL}      = https://github.com/org/repo/pull/123

You are in fix-round mode — follow that section. Apply every fix finding in ${REVIEW_FILE}.
Substitute the values above wherever your instructions reference ${VAR}.
```

A fresh-spawn fallback for an escalation adds the decision block (`communication.md` § #3) and:
_"Apply the decision and complete your stage per your agent instructions. Reconstruct state from
${WORKFLOW} and the escalation event file."_

## Worker lifecycle

Workers up to the pre-ready gate run strictly one at a time. For each:

1. Spawn via `Agent` under the next-numbered name, or wake the idle implementer.
2. The worker does its work, finishes its disk writes, then sends its report (`communication.md`
   § #2).
3. The orchestrator routes off the report, then stops the reporter if it is a reviewer (§ Stopping a
   worker).
4. The orchestrator dispatches the next worker. An escalation pauses at step 2 instead: the decision
   goes back to the same worker, which then finishes and reports.

**Single-writer-per-moment comes from sequential dispatch.** Only one worker holds a write pen at a
time. The implementer gives it up when it reports and takes it back only when you wake it; an
escalating worker keeps it through the pause because nothing else runs until it reports.

**Reviewers are fresh per round** — one that reads the brief and the diff cold isn't anchored on the
last round's reading. **The implementer is not**: it knows why the code is as it is, and a cold
worker would rebuild that on every round. When it is gone, a fresh one rebuilds from disk (§ Why
this shape) and takes over.

The review-loop worker is long-lived too. It **does** write — through the loop skill it pushes
commits and posts PR replies — but single-writer still holds: it starts only once internal review is
clean, and until it reports `done` the orchestrator hands digests to it rather than spawning a
reviewer or waking the implementer. It never writes `workflow.md` or stage artifacts; its durable
state is the loop skill's own files under `${WORKTREE}`, `review-loop-state.json`, and
`review-loop.log`.

## Stopping a worker

**`TaskStop <name>` is the stop.** It ends a named background agent or teammate; after a restart,
pass the resume key instead of the name. A `shutdown_request` message is at most a courtesy before
it — its handshake doesn't reliably complete, so it never counts as having stopped anything.

Stop a reviewer when it has reported done, the review loop when it reports `done`, any worker you
are replacing, and at finish for every worker still in this pipeline's ledger. Never stop a worker
that is waiting on an escalation decision you still intend to send.

A worker is **confirmed stopped** when `TaskStop` succeeded, or when it reported that the agent is
not running. For a worker that hasn't answered since a restart, not recognising it also counts,
because the process that ran it has ended. A command the worker started can outlive it, so before a
replacement starts or the worktree is removed, also check that no process is still working there.
Any other result — an error, a timeout, not recognising any other worker — means termination is
**uncertain**. Record it in the ledger as uncertain; at finish, an uncertain worker keeps the
worktree and branch in place, since a worker that may still be running would be writing into a
directory that no longer exists.

## Permission mode

**The pipeline session needs the autonomy to run unattended — auto mode normally suffices,
`bypassPermissions` removes the remaining stalls — and every worker inherits it.** `Agent`-spawned
teammates run under the parent session's permission mode, and a per-spawn `mode` does not reliably
tighten or loosen it. The lever is the session, set once at launch — not the spawn.

Why this much autonomy: ship-it runs hands-off for hours with nobody attached. Anything that
prompts — a Bash permission wall, an edit confirmation, an MCP approval — stalls a worker the moment
it hits the gate, with no escalation, no message, no signal that anything is wrong. `acceptEdits`
is insufficient: it still gates Bash, and workers run git, gh and the project's toolchain
constantly.

Either mode is safe because the real boundaries live where a worker can't cross them: the brief's
§5 Autonomy bounds, draft-PR isolation, and worktree confinement. For an unattended pipeline, a UI
gate that fails silently is worse than none.

Nothing lets a session read its own permission mode reliably, so **assume the session was launched
with the autonomy the pipeline needs** and spawn without asking. Whoever runs `/garden-claude:ship-it` is
deliberately starting an unattended pipeline; they know the precondition and will say so when it
doesn't hold.

## Why this shape

- **Context economy.** Each agent definition plus the shared `worker-protocol.md` runs to a few
  hundred lines. The worker-reads-its-own-instructions pattern keeps all of it out of orchestrator
  context.
- **Drift control.** One agent definition per role, plus one shared protocol and one Contract. A fix
  in any of them reaches every future spawn without a per-pipeline copy-edit — though a running
  pipeline keeps the plugin copy it started with.
- **Idempotent-instructions parity.** Because the agent definition is stable and a worker
  reconstructs all state from `workflow.md` and the stage artifacts, a fresh spawn mid-pipeline —
  after a death, or as the escalation fallback — behaves the same as the original would have.

The only files in `.ship-it/<branch>/` are the brief and stage artifacts; the orchestrator never
writes per-role instruction files there.
