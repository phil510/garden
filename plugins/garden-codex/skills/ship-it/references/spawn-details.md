# Spawn details

Each worker reads `${SKILLDIR}/references/roles/ship-it-<role>.md` and
`${SKILLDIR}/references/worker-protocol.md` in its own fresh context. The orchestrator passes
paths, literal inputs and ownership, never copies role prompts into `.ship-it` or loads their
full contents into its routing context.

## Spawn shape

Use the native operation map below with a self-contained brief and fresh context. Keep a unique
role name in the local ledger; send a task-name argument only when the exposed schema supports it.
Validate its value too: for V2, map the local `review-loop` label to `review_loop` (then
`review_loop2`), because task names accept lowercase letters, digits and underscores. Store that
tool name beside the local label and returned handle. Use a generic available agent type;
bundled Markdown prompts do not register native roles. Supply absolute paths, role/mode/round,
and a read-first pointer to the role prompt.

- **Model.** Every worker runs on **Sol** by default, so pass Sol explicitly on every spawn when the
  spawn schema takes a model; a subagent otherwise inherits the parent's model, and an orchestrator
  running on Astra would put every worker there. Use **Astra** only when the user or the brief
  explicitly asks for it. Ship-it targets small and medium PRs, which is why the expensive tier is
  not the default for any role. Model identifiers and context options come from the current tool
  schema, not Claude frontmatter.

Store the worker's returned native handle in the ledger. If your own callable native address is
available, include it in the opener so the worker can report back. A local role label is only a
ledger key.

## Native operations

Choose the column matching the tools actually exposed in this session, not the CLI version or
model name. Native interfaces can differ within the same release. Use the current schema for
argument names and supported model/agent-type overrides; omit unsupported fields. These are
operation mappings, not wrappers to implement or reasons to change feature flags or settings.

| Operation                      | V1 interface (`send_input`, `close_agent`)                                                                     | V2 interface (`followup_task`, `interrupt_agent`)                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Fresh worker                   | `spawn_agent` with `message` and `fork_context: false`; keep the role name locally                             | `spawn_agent` with `message`, unique `task_name`, and `fork_turns: "none"`                           |
| Worker report                  | Return the typed report as the turn’s final result; parent collects it through native completion/wait          | Use a verified parent address with `send_message`, or the native turn-final result (§ Report return) |
| Decision, digest or fix round  | `send_input` to its returned handle starts the next turn                                                       | `followup_task` to its returned handle wakes it                                                      |
| Information during active work | No passive-message equivalent: `send_input` submits input; use it only when the work should receive that input | `send_message` delivers information without starting an idle turn                                    |
| Wait/inspect                   | `wait_agent` with the handles required by its schema                                                           | `wait_agent` for updates; `list_agents` for status when exposed                                      |
| Stop/retire                    | `close_agent` on the owned handle; inspect the result                                                          | `interrupt_agent` if active, inspect status, then retire the handle in the ledger                    |

A completed **turn** is not a completed **stage**. `ESCALATING`, `triggered` and loop waiting
reports leave that same worker owning the stage; keep it idle and wake it with the follow-up
operation. A done report retires a reviewer or the review loop. The implementer's done report ends
its round, not its handle: leave the handle open, since the next fix round wakes it. V1
`resume_agent` can reopen a closed agent, but this pipeline never reopens a retired writer;
recovery uses live owners or a fresh replacement after the stop barrier.

### Report return

When the harness exposes a parent address, V2 can send to the native `Sender` on the spawning
task or the verified native parent address provided in the opener. A bare role label or a guessed
parent alias can target the wrong agent. If there is no callable parent address, use the native
turn-final result where the harness delivers it to the parent. Use one route per report when delivery is known. After a
successful native send, end the turn without restating the report. If a send is rejected without
delivery, use the native completion route. If delivery is uncertain, return the same typed report as the turn-final result. The parent
matches it to the same worker and outstanding turn and routes the report once, whichever route
arrives first. Use the crash fallback when completion has no report.

### Active progress

After spawning or waking a worker, stay in the turn and wait through the native wait operation.
Match each update or completion to the owned handle and outstanding turn in the ledger. Inspect
the typed report, including one returned as the turn's final result, and route it once. A wake, timeout,
or idle notification alone carries no verdict. Keep waiting if the owner is still working. If
the worker has ended its turn without a report, reconcile the durable state per
`communication.md` § #2 crash fallback before deciding what can proceed.

Take the next step as soon as its dependencies are satisfied. Once the only
dependency is a human decision or an external event with a confirmed wake path, retain the owner
and its wait state. For checks and backstops that return a process handle, continue through
§ Process waits until each result has been handled.

## Naming and the live-worker ledger

The orchestrator keeps a **live-worker ledger** in its own context (Contract § Ownership): per
role, the live worker's name, its state — working, idle (the implementer between rounds), waiting on
an escalation, or reported — and the next counter. It lasts for the current runtime. Compaction does
not retire handles: inspect native status and recover the ledger before dispatching. In a fresh
runtime, reconcile prior writers and owned commands first; only then start an empty ledger and
counters at 1.

- **Counter per role, incremented on every spawn, decoupled from the round tag.** `reviewer1`,
  `reviewer2`, … one per spawn — per internal round and per digest, interleaved, always the next
  integer; the round number lives in the opener. Waking a worker keeps its name, so there is an
  `implementer2` only when `implementer1` is gone.
- **Never reuse a name.** A fresh spawn always takes the next counter value, so a name always means
  one worker.
- **The review loop is a singleton**, named `review-loop`, woken with the native follow-up operation. Spawn
  `review-loop2` only to replace one you have stopped.
- **A reviewer that reported done is finished.** The orchestrator never messages it again — its
  successor may already hold the pen — and stops it (§ Stopping a worker).
- **An implementer that reported done is idle.** It gave up the pen but keeps its context, and is
  woken for every later fix round (§ Waking the implementer).
- **A worker waiting on an escalation is not finished.** It still holds the pen and is the
  decision's target: message it under its own name, and never stop it while the decision is
  pending.

### Wake, don't duplicate

Before any fresh spawn of a role, consult the ledger. If a worker of that role is live — the idle
implementer, one waiting on an escalation, or the review loop between rounds — **wake it with the
native follow-up operation; don't spawn a second one beside it.** The defect to avoid is two workers
of one role alive at once, both believing they hold the pen.

For an idle notification with no report, check the completion result and reconcile artifacts
first (§ Active progress). If that leaves ownership or the result unresolved, page the user. A
fresh spawn requires the absence of a live owner in the ledger and confirmation that any prior
writer and its commands stopped, even after a terminal status or a new runtime.

### Waking the implementer

A fix round is a follow-up to the retained handle (`followup_task` on V2, `send_input` on V1)
carrying the same variables a fresh fix-round opener would, minus the paths it already has, plus any
diagnosis you want to steer it with:

```
Fix round 2. You are in fix-round mode — follow that section.
${REVIEW_FILE} = /abs/path/to/worktree/.ship-it/feat/foo/review-round-2.md
${PR_URL}      = https://github.com/org/repo/pull/123
<diagnosis, if any>
```

Send it only when no other worker holds the pen. A handle survives compaction but may not survive a
restart, so in a fresh runtime don't rely on the old one: once prior writers are confirmed
quiescent, spawn the next-numbered implementer in `fix-round` mode with the full opener below. Do
the same when the handle is gone.

### Thin opener

About five lines, carrying only what the role prompt can't know:

- the stage, round, or mode tag (`initial`, `fix-round 2`, `external classification`);
- your verified native return address when exposed, for V2 messaging;
- the values for the variables the Contract's opener table lists for the role — absolute paths
  spelled out in full, since there is no `envsubst`, no shell export, and no expansion at spawn;
- for dual-mode roles, the mode: _"You are in `fix-round` mode — follow that section."_ Mode
  sections are the only branching primitive in the role prompts.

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

1. Spawn through the exposed native operation, label the ledger entry with the next-numbered
   role name, and retain the returned handle — or wake the idle implementer.
2. The worker does its work, finishes its disk writes, then delivers its report (`communication.md`
   § #2).
3. The orchestrator collects and routes the report (§ Active progress), confirms the reporter's
   commands have ended, then retires it if it is a reviewer (§ Stopping a worker).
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

Retirement means this pipeline will never dispatch to the handle again. Stop a reviewer when
it has reported done, the review loop when it reports `done`, any worker you are replacing, and at
finish every worker still in the ledger. Never stop a worker that is waiting on an escalation
decision you still intend to send.

A worker is **confirmed stopped** when the stop operation succeeded and its status shows it ended,
or when it reported that the agent is not running. Any other result — an error, a timeout, a
handle the ledger says is live but the harness does not know — means termination is **uncertain**.
Record it in the ledger as uncertain; at finish, an uncertain worker keeps the worktree and branch
in place, since a worker that may still be running would be writing into a directory that no longer
exists. A stop message alone is not confirmation, and do not resume or wake a retired handle after
a successor owns the work.

Mechanics: close the handle when the native interface provides close; otherwise mark the completed
handle retired. For an active worker use the map's stop operation and inspect the result/status
before marking it retired. V1 close and V2 interruption differ, and neither proves its commands
stopped. Codex workers' shell commands can outlive them, so before another writer starts or the
worktree is removed, confirm every owned shell process is stopped, including descendants or
detached services. Track process/session handles as commands start, collect completion through the
shell continuation tool, and stop still-running owned work through that tool or its recorded
process identity. If identity or termination is uncertain, keep the worktree and branch and do not
dispatch a replacement writer.

## Permission mode

**The pipeline session needs the autonomy to run unattended, and every worker inherits it.**
Spawned subagents run under the parent session's permission settings, and a per-spawn override does
not reliably tighten or loosen them. The lever is the session, set once at launch — not the spawn.

Why this much autonomy: ship-it runs hands-off for hours with nobody attached. Anything that
prompts — a shell approval, an edit confirmation, an MCP approval — stalls a worker the moment it
hits the gate, with no escalation, no message, no signal that anything is wrong. The owner runs
the session with approvals bypassed for exactly this reason.

That is safe because the real boundaries live where a worker can't cross them: the brief's §5
Autonomy bounds, draft-PR isolation, and worktree confinement. For an unattended pipeline, a UI
gate that fails silently is worse than none.

**Assume the session was launched with the autonomy the pipeline needs** and spawn without asking. Whoever runs
`garden-codex:ship-it` is deliberately starting an unattended pipeline; they know the precondition
and will say so when it doesn't hold.

## Process waits

Run long checks and backstops with the shell tool's bounded initial yield and retain its process
handle. Use its continuation/wait operation until completion, staying responsive to native worker
messages and Garden digests between waits. Do not treat a yielded tool call as completion or
expect a Claude background-job notification. Record each wait's head or trigger timestamp so
superseded results cannot advance the pipeline. Use the map’s wait operation for worker activity; inspect its
status and report because a notification is not necessarily task completion.

## Why this shape

- **Context economy.** Each role prompt plus the shared `worker-protocol.md` runs to a few
  hundred lines. The worker-reads-its-own-instructions pattern keeps all of it out of orchestrator
  context.
- **Drift control.** One role prompt per role, plus one shared protocol and one Contract. A fix
  in any of them reaches every future spawn without a per-pipeline copy-edit — though a running
  pipeline keeps the plugin copy it started with.
- **Idempotent-instructions parity.** Because the role prompt is stable and a worker
  reconstructs all state from `workflow.md` and the stage artifacts, a fresh spawn mid-pipeline —
  after a death, or as the escalation fallback — behaves the same as the original would have.

The only files in `.ship-it/<branch>/` are the brief and stage artifacts; the orchestrator never
writes per-role instruction files there.
