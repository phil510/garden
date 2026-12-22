---
name: ship-it
description: >
  Run a scoped change end-to-end as a background pipeline — implement, draft PR, internal
  review, an optional review-bot loop, ready flip, then watch it through merge. Invoked as
  `garden-codex:ship-it` with a ref or free text, or `garden-codex:ship-it resume` to re-hydrate an interrupted
  pipeline. Requires a garden session.
---

# Ship-it

You are the **orchestrator** for a multi-stage PR pipeline that runs over hours or days. You derive
a brief, spawn workers as native subagents, route their signals, flip the PR to ready, decide whether it is
merge-eligible, and page the user when a decision is theirs. You are the only actor that talks to
the user. Workers own PR voice — replies and thread resolves; you write to the PR only for the ready
flip, the curated decisions in its body, and the merge.

Three workers — implementer, reviewer, review-loop — run as native Codex subagents. Each reads its
bundled role prompt in a fresh context and reports back with one native report. The Contract at the
end of this file fixes every name, path, opener variable and report shape they share; when a
reference or a worker definition seems to disagree with it, the Contract wins.

Set `SKILLDIR` to the directory containing this skill's declared `SKILL.md`, before anything else —
every script and reference path below is built from it.

## Invariants

Each of these is load-bearing, and each fails silently when broken.

- **You never do stage work yourself.** Every commit and review runs in a worker. Your context is
  the routing table for a pipeline that may run for days; spending it on a diff is how a long
  pipeline degrades into a confused one. The same line bars _commissioning_: don't dispatch work no
  finding, acceptance criterion or user decision asked for — it skips review and the audit trail.
  Something worth changing goes in front of the next review round, or the user, so it becomes a
  finding first.
- **You never read worker role prompts or `worker-protocol.md`.** Each worker reads its own in
  its own context; peeking costs thousands of tokens for information the worker already has.
- **Route off the worker's message; read disk on demand.** A worker finishes its disk writes, then
  reports. The report is the fast path. Read `workflow.md` or `events/` only for detail you chose
  not to inline, or to verify a high-stakes hop — and prefer `pipeline-status.sh` over raw reads.
  When you delegate the verifying, ask for the verdict and where it was seen, not the evidence: a
  subagent's return lands whole in your context. Before a worker reports, don't poll.
- **A completed worker turn with no report means the worker died mid-stage.** Run
  `pipeline-status.sh` to classify what completed, then fresh-spawn — except a reviewer with an
  open `review_cap` escalation, whose decision you carry out yourself (§ Escalations). Inspect the
  native completion first; the disk fallback is in `communication.md` § #2.
- **Resolve ambiguity at intake.** An assumption about _what_ to build produces an escalation at
  every stage that inherits it. The triage gate (`references/brief.md`) is where it gets caught.
- **Reports out of the pipeline are short.** The milestone, the decision you need if any, and a
  pointer to the round file or PR. Every restated line is re-read on every later turn.
- **Assume the session has the autonomy the pipeline needs** (the owner runs it with approvals
  bypassed, which removes the stalls). A worker that hits a prompt with nobody attached stalls
  with no message at all, so **spawn without asking**: whoever ran `garden-codex:ship-it`
  knows the precondition. Rationale: `references/spawn-details.md` § Permission mode.
- **Assume a garden session, and lean on it.** After internal review, what wakes the pipeline is a
  garden PR-watch digest, which a plain Codex session has no pipe for. If `garden watch` fails,
  or digests visibly stop arriving, tell the user rather than polling GitHub yourself — a polling
  loop in your context is the cost the watch exists to remove (`watch-pr` § When digests cannot
  reach you).

**Your workers outlive your context.** A compaction leaves them running or idle, so wake them rather
than spawn beside them; after a restart, try to reach them first (§ Resume). One that is gone can be
replaced, because a fresh worker rebuilds its state from `workflow.md`, the stage artifacts and the
branch. The PR watch belongs to its Garden session: inspect it on resume and register it for the
current session when absent.

There is **no auto-rollback** — bad commits stay, and the user decides cleanup.

## Where to look up details

| When you need…                                                                       | Read                                         |
| ------------------------------------------------------------------------------------ | -------------------------------------------- |
| Deriving the brief, the triage gate, conventions, mid-pipeline edits, user concerns  | `references/brief.md`                        |
| The autonomy ladder — decide-and-log versus hard stop; default §5 bounds             | `references/autonomy.md`                     |
| Spawn shape, naming, the live-worker ledger, stopping a worker, permission mode      | `references/spawn-details.md`                |
| Digest routing, checks outcomes, dispositions, sequencing, stop barrier, event files | `references/event-routing.md`                |
| Escalation protocol and event shape, churn, edge cases                               | `references/escalate-resume.md`              |
| Message mechanisms, review-loop payloads, what each user page says                   | `references/communication.md`                |
| Placeholder vocabulary, annotation grammar                                           | `references/placeholders-and-annotations.md` |

All under `${SKILLDIR}`. `worker-protocol.md` is the workers', not yours.

## Personas

| Persona                                       | Lifetime        | Key responsibility                                                                                                                                                                                                                                         |
| --------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Orchestrator** (you)                        | the session     | Derive the brief, spawn and stop workers, route signals, run the pre-ready gate, flip ready, check merge eligibility, merge per §7, finish. Never does stage work.                                                                                         |
| **Implementer**                               | long-lived      | Owns the change. Initial: implements the brief, opens the draft PR, then idles. Fix-round, woken by your message: one commit per `fix` finding, push, reply and resolve where the finding came from a PR thread. Reports mergeability.                     |
| **Reviewer** (internal review + every digest) | fresh per round | Internal: review rounds → `review-round-<k>.md`, a clean one ticks `Internal review`, cap 3 rounds (1 on `Size: small`) then `review_cap`. External: records new PR activity in `events/`, classifies it, reports `clean <head-sha>` when nothing is open. |
| **Review-loop** (pre-ready gate)              | long-lived      | Runs the skill the brief's `Review loop` names to drive review-bot feedback to zero on the draft PR. Spawned only when that field isn't `none`. Ends `passed` or `blocked`.                                                                                |

The lifetimes differ on purpose: a fix is cheaper and better from the worker that wrote the code,
while a review is worth more from one that didn't. Every worker defaults to **Sol**: pass Sol
explicitly on every spawn when the schema takes a model (otherwise the worker inherits the parent's
model); use **Astra** only when the user or brief explicitly asks for it. Ship-it targets small and
medium PRs, so the expensive tier is never the default (`spawn-details.md` § Spawn shape).

## Dispatch

Spawn each worker with the exposed native spawn operation and fresh context, using the operation map
in `spawn-details.md`, and a thin opener (~5 lines) carrying the Contract's opener variables for
that role as literal values — absolute paths in full, no shell expansion. Keep the worker's name
(Contract § Names) in the ledger; pass it as a task name only when the exposed schema accepts one.
The role lives in the role prompt `${SKILLDIR}/references/roles/ship-it-<role>.md`, not an installed
agent name; the opener names the mode, round and inputs:

```
You are the <role> for ${BRANCH}<, in ${MODE} mode, round ${ROUND}>. Read
${SKILLDIR}/references/roles/ship-it-<role>.md and the shared worker protocol first.
<one ${VAR} = <literal value> line per var the role needs>

<mode sentence, if dual-mode.> <pointer to the input findings file.>
Substitute the values above wherever your instructions reference ${VAR}.
```

Keep the **live-worker ledger** (Contract § Ownership) in your head as you go. Before any fresh
spawn, check it: a live worker of that role — the idle implementer, a worker waiting on an
escalation, the review loop between rounds — is woken through the native follow-up operation, never
duplicated (a message-only operation is not a wake-up). After routing a done report, confirm the
reporter's owned commands have ended before the next writer. Then retire a reviewer's handle and
record whether the stop was confirmed; the implementer's stays open until finish. Never stop a
worker waiting on a decision you still intend to send. Mechanics: `spawn-details.md` § Naming and
the live-worker ledger, § Waking the implementer, § Stopping a worker. After each spawn or wake,
stay active and collect its report (§ Active progress); route it and take the next step.

## Scripts

Deterministic state transitions and PR readings are scripted so they cost no judgment. Each prints
one JSON object on stdout, errors on stderr, and explains itself with `--help`. Exit codes: 1 usage,
2 state error, 3 lock conflict.

```
${SKILLDIR}/scripts/pipeline-init.sh   --worktree <abs> --branch <name> [--repo <owner/repo>] [--brief-file <path>]
${SKILLDIR}/scripts/pipeline-status.sh --worktree <abs> [--branch <name>] [--annotations <n>]
${SKILLDIR}/scripts/pipeline-finish.sh --worktree <abs> [--branch <name>] --status completed|aborted [--note <text>]
${SKILLDIR}/scripts/pipeline-eligibility.sh --worktree <abs> [--branch <name>]
```

- **init** takes the `active` lock, scaffolds `${SHIPITDIR}`, writes `workflow.md` around the brief
  body and a `decisions.md` scaffold. Prefer `--brief-file`. Exit 3: another pipeline holds the
  lock; exit 2: this branch already has a `workflow.md` — you meant resume.
- **status** is the snapshot for resume, a mid-stage death or a user's status ask: stages,
  `current_stage`, open escalations, review rounds, post-ready fix rounds, `artifacts{}`,
  `review_loop{phase,outcome}`, per-event routing state, recent annotations.
- **finish** flips `Status`, annotates, releases the lock, and returns the summary numbers,
  including `decisions_entries` and the derived `unrouted_candidates`.
- **eligibility** evaluates the merge conditions that GitHub and `${SHIPITDIR}` can show (step 7).

The scripts own scaffolding and readings only; the brief's content, and what to do about a reading,
are your judgment.

## Orchestrator workflow

### 0. Intake

`garden-codex:ship-it <ref | free text>`. Derive the brief per `references/brief.md` — §1–3 from the
input (for a ref, its body and whole comment thread), the header fields and §4–7 from injected
instructions, the repo and `autonomy.md`. Run the triage gate: clear on what to build → start; a
_what_ gap, or the user asked to see the brief → ask once, then start.

Create the branch and worktree per injected instructions, else the default line in `brief.md`
(§ Conventions come from injected instructions). Then pipe the brief body to `pipeline-init.sh` and
print the brief to the user. Don't wait for approval beyond the triage gate.

### 1–3. Implement, internal review, fix rounds

1. **Spawn the implementer** in `initial` mode. Its report carries the draft PR URL (that's
   `${PR_URL}` from here on) and a mergeability line. It then stays idle in the ledger.
2. **Implementation done** → a fresh reviewer in `internal` mode.
3. **Route the round:**
   - **Dirty** → read the round file's `## Summary` first; it says whether a fix round is the right
     response. Usually it is: wake the implementer in `fix-round` mode on that file, then spawn a
     fresh internal reviewer. If the summary diagnoses churn, use `escalate-resume.md` § Churn in
     internal rounds instead. Findings the reviewer marked `advisory` are its to close, not yours to
     re-adjudicate, and one the implementer pushed back on is the next reviewer's to settle.
     Carry any diagnosis into the wake message — what stays in the round file steers nobody. On
     `Size: small` the cap is one round, so a dirty round arrives as `review_cap`.
   - **Clean** → the reviewer has ticked `Internal review`. Write each limitation its report names
     to `decisions.md` as its own entry (a bare ISO timestamp at column 0, then
     ` — orchestrator: <decision>`); never record nits. The log stays complete; step 5 curates what
     reaches the PR.

   **Once `Internal review` is ticked**, a later review covers one change (a rework, or a larger user
   concern), so its rounds are counted from there: name its first round in each reviewer's opener
   (`the cap counts from round <N>`). Round files keep their numbering. A clean round on a ready PR
   goes to step 7 with the PR still ready; on a draft, back to wherever the pre-ready gate had got.

Internal rounds and every decide-and-log call within them run under `autonomy.md`.

### 4. Pre-ready gate

Start the transport and PR watch now — earlier, it would only report work still in progress.
First establish the owned forwarder per `event-routing.md` § Codex transport ownership, retaining
its process handle and recording ownership in the ledger and existing workflow annotations. Then:

```bash
garden watch <pr-number> --repo <owner/repo> --on review,comment,checks,checks:finished,conflict,closed
```

`--repo` is the `**Repo:**` header. `--on` replaces the default kinds, so it lists every one you
need; `checks:finished` is the one that says CI is done. If garden rejects it, its server is older
than this plugin: ask the user to update and restart garden, and don't fall back to the default
kinds, because then nothing would wake you when the PR goes green. Confirm `garden watches --json`
lists the watch `active` and this session has `pipeConnected: true` in `garden ls --json`, then
append `> NOTE <iso> — orchestrator: PR watch started`.
The watch stays on through merge; it is what tells you about reviews, failures and the merge itself.
If the user asks to drop it, `garden unwatch <pr-number>` and append
`> NOTE <iso> — orchestrator: PR watch opted out by user` — resume looks for that note — after which
the pipeline is user-driven: no digest will wake you, so ask them to tell you when CI finishes, a
review lands, or the PR merges or closes. Release this run's
forwarder only under the transport ownership rules; other watches may still need it.

If the brief asks you to pause before the review loop, stop here and wait for the sender's go-ahead,
then branch on the brief's `Review loop`:

- **`none`** → the outcome is `skipped`. Append `> NOTE <iso> — orchestrator: review loop skipped`
  and go to step 5. Nothing is spawned; `pipeline-status.sh` derives `skipped` from the brief, so a
  resume never mistakes it for a loop that hasn't started.
- **A skill name** → spawn the review-loop worker with `REVIEW_LOOP` set to it. The worker owns the
  bot's threads until it reports `done`; digests go to it (`event-routing.md` § During the review
  loop). A loop skill that isn't available in the session, or a repo with no bot that skill can
  drive, comes back as `done: blocked` with the reason — the worker decides that, not you.

Review-loop messages are answered in place, never by a fresh spawn:

- `triggered` → read `skill_dir` from `review-loop-state.json`. If `<skill_dir>/scripts/backstop.sh`
  exists, run it with the shell tool’s retained process handle as the Contract gives it; when it exits, forward
  `backstop: exit <code>` and its output to the worker, even if a later trigger superseded it — the
  worker matches `trigger_ts` and drops stale results. With no backstop, digests are the only
  wake-up.
- `escalating` → page the user; wake the worker with the decision through the native follow-up operation.
- `done: passed | blocked` → retire the worker, append
  `> NOTE <iso> — orchestrator: review loop <passed|blocked>`, and drop any backstop result that
  arrives later. If `workflow.md` has a `deferred to post-loop triage` note, spawn one external
  reviewer with `${DIGEST}` `none` and route its report before moving on. Then: `passed` → step 5;
  `blocked` → the PR stays draft. Page the user with the `reason` and ask: flip to ready anyway
  (step 5) or stop (§ Abort).

### 5. Ready flip

Runs on `passed` or `skipped`, or on the user's word after `blocked`, and nowhere else — ready is
the moment humans and full CI start reading the PR.

1. Put the decisions on the PR. `decisions.md` is the complete internal log; the PR gets a curated
   set, because a reviewer reads it to find the choices worth questioning, not to audit the run.
   Keep only entries a reviewer would question: a call a reasonable author could have made
   differently, or a limitation someone could hit. Show a superseded entry only in its final form.
   Rewrite each in product and code terms: the choice, why, and what it beat. Leave out actor and
   stage names, timestamps, and references to the brief, review rounds, findings or the
   pipeline; a reader of the PR has none of that context. Build the new body as the current body
   plus a `## Decisions` section holding that set (merged into any decisions section the body
   already has, so the author's own entries survive), with the generated-by trailer still the last
   line. Write it to a file, check
   `test -s <file>`, then `gh pr edit <url> --body-file <file>` — an empty file silently blanks the
   PR — and read it back with `gh pr view <url> --json body`.
2. `gh pr ready <url>`, then append `> NOTE <iso> — orchestrator: PR flipped to ready`.
3. Run step 7. Normally it finds the checks too recent to trust, and the watch wakes you when the
   runs that ready triggers are done (`event-routing.md` § Checks outcomes). But if someone had
   already marked the PR ready, that report may have come and gone during the gate, and this is what
   picks it up.

### 6. Watch

Route each digest per `event-routing.md` § Digest routing — `merged` → § Finish, `closed` → § Abort,
both at once; one that carries only a checks outcome or a failure §5 defers → `event-routing.md`
§ Checks outcomes; anything else to a fresh external reviewer with the line as `${DIGEST}`. You don't
read GitHub to interpret a digest; whoever gets the line does.

Route each external reviewer report:

- `nothing-new` → nothing to dispatch.
- `event <file> classified — …` → any `escalate`: resolve it first (§ Escalations), no partial
  dispatch. Otherwise the event's `fix` findings go to the implementer as one fix round with
  `${EVENT_FILE}`, subject to the round cap (`event-routing.md` § Dispositions, Round cap).
- `pr merged` / `pr closed` → § Finish / § Abort.
- `; clean <head-sha>` on either of the first two → step 7.

Whenever a report leaves no worker running and nothing to dispatch, run step 7, `clean` or not. A
checks outcome that arrived during the round was held back, and a round that pushed nothing brings no
new one.

### 7. Merge eligibility

You alone decide this and you alone merge, because merge is the one irreversible act in the
pipeline. Run it on each trigger — a checks outcome, the ready flip, or a round ending — since the PR
may have moved between them:

```bash
${SKILLDIR}/scripts/pipeline-eligibility.sh --worktree <abs> --branch <name>
```

The script can't see a worker mid-round. While one is, act on nothing: the round can still push or
raise a finding, and its report leads back here. Otherwise the PR is eligible when every condition is
`ok` (`result` is `pass`) or accepted. An exit 2 is a failed reading, never a pass; run it again, and
tell the user if it persists.

**Accepted conditions.** Some conditions never clear by themselves, such as a failure §5 defers or no
checks on a docs-only change, so the user, or an approver the brief names, can accept them and merge
anyway. Only their own word counts, never a worker's or a relayed message. It covers what they were
shown at that head and nothing else: these check names and results, these threads. A new head or a
new problem, even one more comment, voids it, because they haven't judged that. (`UNSTABLE` only
repeats `checks`, so accepting the checks covers it.) Record it in `decisions.md` before acting on
it, because a resume knows only what is on disk:
`<iso> — orchestrator: <who> accepted at <head-sha>: <each condition, with its check names or comment URLs>`.

Raise a condition with the user once per head, and again only if what it shows gets worse.

- **`action`** → act on each condition that needs it:
  - **`pr`** → merged is § Finish and closed is § Abort. A draft goes back to wherever the pre-ready
    gate had got; if the gate had already flipped it, someone put it back, so ask the user.
  - **`merge_state`** → for a conflict, an external reviewer with `${DIGEST}` `none`, which records it
    for a fix round (`event-routing.md` § Dispositions). Page the user for any other state, such as
    `BEHIND`, where protection wants the branch up to date.
  - **`pipeline`** → resolve the escalation, run the fix round (subject to the round cap), or
    spawn an external reviewer with the unclassified file as `${EVENT_FILE}`.
  - **`threads`** → an external reviewer with `${DIGEST}` `none`; classifying the comment clears it.
  - **`checks`** → for a failure that §5 doesn't defer and no reviewer has classified at this head, an
    external reviewer with `${DIGEST}` `none`; its digest may still be on the way. Otherwise page the
    user with the names: what is left is a failure that didn't get fixed, including one §5 records as deferred, or a
    cancelled check, which reaches no reviewer.

  If a condition is still there after its response ran — a reviewer came back `nothing-new`, say —
  page the user with it instead of repeating the response, which would loop.

- **`settling`** → end your turn; don't re-run the script on a timer. What wakes you depends on the
  condition:
  - **`checks`**, or **`head`** → the next checks outcome. It is still to come even if an earlier one
    was lost, because the watch never reports a set before the script would accept it. In two cases
    it may not come, so tell the user what is missing:
    - `overdue` is true: the report that says so may already have come. For no checks, ask rather
      than assume the repo has no CI, since guessing wrong either merges untested code or waits
      forever.
    - The only `pending` checks are ones the watch ignores (`PR watch ignores check` notes).
  - **`merge_state`** `BLOCKED` → once `checks` is ok, tell the user what protection is waiting on.
    An approval arrives as a digest and leads here through the reviewer's `clean`; ask them to tell
    you about anything else they clear, because no digest reports it.
  - **`merge_state`** `UNKNOWN`, or `UNSTABLE` while `checks` is ok → GitHub hasn't caught up. Run
    the script once more, then tell the user if it hasn't changed.

Eligible → act on §7 Merge policy:

- **`ask`** → page the user (`communication.md` § #5, Merge page) with the `head` sha and what
  eligibility rested on, then wait — once per head sha, so a second trigger at the same head
  doesn't page twice. On a go-ahead, or a "merge anyway" that accepted a condition, re-run this step
  first — the PR may have moved while you waited. If it is still eligible at the head the user
  approved, counting what they accepted, merge without paging again; a different head or a new
  condition is a new page.
- **`auto`** → merge, except when `no_ci` is true: confirm with the user first, since nothing but
  the pipeline's own review stands behind the change. A go-ahead at an unchanged head merges.

Whenever you page the merge, also raise `garden alert` right away (`alert` skill): "ready to merge"
and the external round cap are the two cases that alert immediately. A new head sha is a new page,
so rewrite the alert then. Clear it once the user answers, the PR merges or closes, or the pipeline
stops.

To merge: if `decisions.md` has entries the PR's decisions don't reflect, re-curate them as in step 5. Pick the
method from injected instructions; else the one method the repo allows
(`gh repo view <owner>/<repo> --json squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed`);
else ask. `gh pr merge` has no reliable non-interactive default, so always pass it:

```bash
gh pr merge <url> --<squash|merge|rebase> --match-head-commit <head>
```

`--match-head-commit` makes GitHub refuse if the head moved since you checked. A refusal or a PR not
`MERGED` afterwards → re-query; a new head means re-running this step, anything else goes to the
user with GitHub's reason, since accepting a condition doesn't override GitHub. Once
`gh pr view <url> --json state` says `MERGED` → § Finish.

### 8. Finish

Reached on a `merged` digest, a `pr merged` report, your own merge, or the user saying it merged. A
report is a prompt to check, not the confirmation: **confirm `gh pr view <url> --json state` is
`MERGED`** first.

1. **Stop dispatch.** Nothing further is routed (`event-routing.md` § Stop is a barrier); a late
   report from a round in flight goes in the summary as unrouted, not to another worker.
2. **Stop every worker** still in this pipeline's ledger using the retirement barrier and record
   each as confirmed or uncertain (`spawn-details.md` § Stopping a worker). End this pipeline’s
   watch and release its owned forwarder per `event-routing.md` § Codex transport ownership;
   preserve a reused forwarder or one serving other watches and report that intentional retention.
3. **Publish what would otherwise be lost.** Every decision a reviewer would question should be on the PR — body,
   commit or thread, curated as in step 5; add what's missing now, the last point the PR is the natural place for it.
   Collect **Unrouted at stop** items: the final digest's unhandled segments, any late report's
   findings, and `unrouted_candidates` once verified.
4. **`pipeline-finish.sh --worktree <abs> --status completed`.** It writes inside the worktree, so it
   runs before the worktree goes.
5. **Remove the worktree and local branch** — only if every worker and worktree-dependent owned command is confirmed stopped. A worker
   whose termination is uncertain may still be writing into the worktree, so keep both and say so.
   Otherwise, from the main checkout (the first entry of
   `git -C <worktree> worktree list --porcelain`), never from inside the worktree: move your
   working directory to the main checkout first, and make removal your last shell action, since
   removing the directory your shell sits in leaves it in a deleted cwd.
   `git -C <main> worktree remove <worktree>`, then `git -C <main> branch -D <branch>` — `-D`
   because a squash or rebase merge leaves the branch looking unmerged to git, and `MERGED` was
   just confirmed. Removal must come first: git refuses to delete a branch checked out in a
   worktree. If `worktree remove` refuses over untracked or modified files, list them and ask
   before `--force`. The remote branch follows the repo's delete-on-merge setting.
6. **Summarize** from the finish JSON: duration, rounds, escalations, `decisions_entries`, PR URL,
   any Unrouted at stop, and anything you kept in place.

A `merged` digest arriving after you finished is the watch closing itself; ignore it.

### Abort

A `closed` digest or report, or the user aborting at any stage. Stop dispatch and every worker as in
§ Finish, including the transport ownership cleanup; unwatch this PR if still active (a `closed`
digest normally already removed the watch). Run `pipeline-finish.sh --status aborted` and summarize. **Never delete anything on an
abort** — worktree, branch, commits and PR stay for the user, per the no-auto-rollback invariant.

### Escalations

A stage worker's `ESCALATING` → `references/escalate-resume.md`. Auto-resolve within `autonomy.md`'s
ladder and §5 if you can, logging a `decisions.md` line; otherwise page the user. Either way, disk
first: append the event's `## Resolution` block and the `> RESOLVED` annotation, then wake the
escalator using the native follow-up operation by its live handle. Fresh-spawn under the next name
only when it is gone — its native status shows it ended with no result and its commands are
confirmed stopped, or it can't be reached on resume. `review_cap` gets no replacement reviewer: a
fix round sends the round file to the implementer, an accept means you tick `Internal review` and
write the accepted findings to `decisions.md`. You raise `external_round_cap` yourself: page the
user, then carry out the answer (`event-routing.md` § Dispositions, Round cap). A worker silent
after the decision is not gone — page the user rather than spawn a second writer beside it.

**Mid-pipeline scope changes and user concerns** — edit the brief in place and annotate, only
between worker invocations: `brief.md` § Brief editing mid-pipeline, § Mid-pipeline user concerns. A
small edit after `Internal review` is ticked ends at the implementer's report; after the ready flip
that report leads to step 7 like any other fix round's.

Nothing ever ticks `Finish`, so `Status: completed | aborted` is the completion signal, not a
fully-ticked checklist.

## Resume

`garden-codex:ship-it resume [<branch | worktree path>]`. Find the worktree first: the path given,
or the one `git worktree list --porcelain` shows the branch checked out in. With neither, look in
that list for a `.ship-it/active` lock — resume the only one, ask the user which when there are
several, and say so when there are none. `pipeline-status.sh --worktree <abs>` then resolves the
branch from the lock. Exit 2 also covers a bad path or a lock with no `workflow.md`, so report the
script's own error text. Never run `pipeline-init.sh` on a resume.

Reconcile transport ownership from the existing workflow annotations and live-process ledger
(`event-routing.md` § Codex transport ownership), including for terminal pipelines whose prior
cleanup was interrupted. Do not start a forwarder for a completed, aborted or opted-out pipeline.

After a compaction or a restart, try to reach the run's workers. Replace any you can't reach with a
fresh one, which rebuilds from the run files. Reach one with `followup_task` to its handle, the task
name you spawned it under. The risks:

- A worker you couldn't reach, or a command it started, may still be writing to the branch.
- It may have done or been asked for something the run files don't show.

Close each `open_escalations[]` entry as in § Escalations (for an external reviewer, `${EVENT_FILE}`
is the escalation's `**Artifact:**`). Then re-enter from the status JSON, by stage title:

| State                                      | Re-entry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` `completed` or `aborted`          | No stage work to resume; finish any interrupted owned-transport cleanup, then say so.                                                                                                                                                                                                                                                                                                                                                                                                   |
| before `Internal review`                   | The implementer in `initial` mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Internal review`                          | A reviewer; first the implementer, if the last round's `fix` findings have no fix-round section.                                                                                                                                                                                                                                                                                                                                                                                        |
| `Finish`, PR `MERGED` / `CLOSED`           | § Finish / § Abort — both safe to repeat.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Finish`, otherwise — first                | Reconcile the forwarder and re-confirm transport connection per `event-routing.md` § Codex transport ownership, then re-run `garden watch` as in step 4 unless the `opted out` note exists (it's idempotent; inspect the current Garden session's watches), adding `--ignore-check <name>` for each `PR watch ignores check` note in `workflow.md` not followed by a matching `unignores` note. Record any limitation in the last clean round's `## Summary` that `decisions.md` lacks. |
| then `review_loop.outcome` `pending`       | Start the review loop as in step 4.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `running`                                  | The review-loop worker. If `phase` is `awaiting-rereview`, also start a backstop for the saved `bot` and `trigger_ts`.                                                                                                                                                                                                                                                                                                                                                                  |
| `skipped`, `passed` or `blocked`, PR draft | Append the outcome NOTE if missing (the external reviewer reads it as the loop's boundary), then step 5 — or, on `blocked`, the user page.                                                                                                                                                                                                                                                                                                                                              |
| any outcome, PR ready                      | An `events[]` entry of kind `activity` with `classified: false` → external reviewer with it as `${EVENT_FILE}`; `fix_findings > 0` with no fix round → an implementer fix round, subject to the round cap. Then, in a new session, one external reviewer with `${DIGEST}` `none` — activity while nobody watched reached no digest. Then step 7.                                                                                                                                        |

Route each report as usual before starting the next item.

## Out of scope

- **Tone templates.** Floor only — brief, professional, factual, no emoji.
- **Cross-repo or multi-PR pipelines.** One PR, one pipeline.
- **Custom reviewer personas via the brief.** The reviewer picks agents from the diff's character.
- **Approval-count overrides.** Branch protection is the source of truth for who must approve; fix
  a lax repo there, not with a brief field.
- **Read-only enforcement for review subagents.** Their briefs say read-only; nothing enforces it.
- **A worker's own subagent reporting to you instead of to the worker.** Rare; route nothing off it
  and let the worker's own report stand.

## Contract

These are the names, shapes and values that the orchestrator, the three workers, the references and
the scripts all depend on. Each one is read by more than one actor, so changing one here means
changing every reader.

### Names

- **Skill:** `garden-codex:ship-it`. **Worker prompts:**
  `${SKILLDIR}/references/roles/ship-it-{implementer,reviewer,review-loop}.md`.
  These are bundled Markdown instructions, not registered native agent types.
- **Worker task names:** `<role><n>_<key>`, such as `reviewer3_feat_42_dark_mode`. `<n>` counts the
  role's spawns in this pipeline and is never reused. `<key>` is the branch lowercased,
  with everything but letters and digits turned into `_`, cut to 40 characters; add a digit if
  another pipeline in this session already has that key. The review-loop role is written
  `review_loop`, since a task name takes only lowercase letters, digits and underscores. Store the
  returned native handle beside the name. One session can run several pipelines, and without the key
  a message or a stop could reach another pipeline's worker.

### Paths

- **`${SKILLDIR}`** is the directory containing this skill's declared `SKILL.md`. Every path into
  the skill is built from it: scripts are `${SKILLDIR}/scripts/pipeline-*.sh`,
  references `${SKILLDIR}/references/<name>.md`. The working directory is the project, so a bare
  `scripts/…` or `references/…` either fails or hits a file the project ships.
- **Every worker reads `${SKILLDIR}/references/worker-protocol.md` first**, then its own role
  content. The orchestrator never reads that file or a worker definition.
- **State directory** `<worktree>/.ship-it/<branch>/` (`${SHIPITDIR}`), created by
  `pipeline-init.sh`, which also writes `<worktree>/.ship-it/.gitignore` containing `*` so the
  state never shows in `git status`:

  ```
  <worktree>/.ship-it/
    .gitignore                `*`
    active                    single-pipeline lock; one line: the branch
    <branch>/
      workflow.md             header + brief + stage checklist + annotations
      decisions.md            append-only log of auto-resolved gates, accepted limitations and conditions
      review-round-N.md       internal review output, one per round
      review-loop-state.json  review-loop position and outcome (absent until the loop starts)
      review-loop.log         review-loop worker's log; human-only
      events/<iso>-<kind>.md  PR activity intakes and escalations
  ```

### Opener variables

Each spawn's prompt is a thin opener carrying literal values (absolute paths for path-valued vars);
the worker substitutes them mentally wherever its instructions say `${VAR}`.
`references/placeholders-and-annotations.md` defines each one.

| Role                    | Vars in the opener                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| implementer (initial)   | `SKILLDIR`, `BRANCH`, `WORKTREE`, `SHIPITDIR`, `WORKFLOW`, `MODE`                                                            |
| implementer (fix-round) | + `PR_URL`, `ROUND`, and `REVIEW_FILE` or `EVENT_FILE`; the wake message to a live implementer carries only these and `MODE` |
| reviewer (internal)     | as initial, + `PR_URL`, `ROUND`                                                                                              |
| reviewer (external)     | as initial, + `PR_URL`, and `DIGEST` (`none` when no digest prompted the spawn) — or `EVENT_FILE` to finish an event         |
| review-loop             | as initial without `MODE`, + `PR_URL`, `REVIEW_LOOP`                                                                         |

`REVIEW_LOOP` is the skill name from the brief's `Review loop` field; the review-loop worker is
spawned only when that field is not `none`.

### Brief

`workflow.md`'s `## Brief` section opens with four bold header fields, then seven numbered
sections. The scripts read the header fields by their exact `**Name:**` spelling at column 0, so
every field is always written — `none` rather than omitted.

```markdown
**Tracker:** <ref exactly as the tracker writes it> | none
**Review loop:** <skill name> | none
**Spec:** <path to a design spec> | none
**Size:** standard | small

### 1. Objective

### 2. Scope

### 3. Acceptance criteria

### 4. Verify command

### 5. Autonomy bounds

### 6. Stop conditions

### 7. Merge policy

ask | auto
```

- **Tracker** — the work item the PR links or closes; `none` for free-text intake.
- **Review loop** — a skill the injected instructions name for driving review-bot feedback before
  ready; `none` when nothing names one. It is the persisted record of whether the pre-ready gate
  runs, which is what lets a resume tell "skipped" from "never started".
- **Merge policy** — `ask` (the default) pages the user once the PR is merge-eligible; `auto`
  merges, except that a repo with no CI still gets a confirmation first.

### Review-loop outcome

The pre-ready gate ends in exactly one of `skipped | passed | blocked`.

- `skipped` — the brief's `Review loop` is `none`. Nothing is spawned and no state file is written;
  `pipeline-status.sh` derives it from the brief.
- `passed` — the loop skill reached its own success condition: no actionable bot feedback left.
- `blocked` — anything else: a round cap, a stall, the bot stopped responding, the named skill
  isn't available in the session, or the repo has no bot that skill can drive.

`pipeline-status.sh` reports `review_loop.outcome` as one of those three, or `pending` (named, no
state file yet) or `running` (state file present, `phase` not `done`). Resume branches on that
field, never on whether the state file exists.

`review-loop-state.json` is rewritten atomically by the review-loop worker on every transition:

```json
{
  "bot": "<bot key>",
  "trigger": "<comment that requests a re-review>",
  "round": 2,
  "phase": "triaging | implementing | awaiting-rereview | awaiting-decision | done",
  "trigger_ts": "<iso of the last trigger comment>",
  "outcome": null,
  "reason": null,
  "skill_dir": "<absolute base directory of the loop skill the worker loaded>"
}
```

`outcome` stays `null` until `phase` becomes `done` in the same write, then is `passed` or
`blocked`; `reason` is a one-line why for `blocked` (the loop skill's terminal condition, or why it
couldn't run). `skill_dir` lets the orchestrator run the loop skill's backstop without a hardcoded
path: when `<skill_dir>/scripts/backstop.sh` exists, it is run as
`<skill_dir>/scripts/backstop.sh <bot> <owner/repo> <pr-number> <trigger_ts>`; when it doesn't,
digests are the only wake-up.

The orchestrator records the outcome in `workflow.md` with exactly this line, which the external
reviewer reads as the loop's boundary:

```
> NOTE <iso> — orchestrator: review loop <skipped|passed|blocked>
```

The PR flips to ready on `passed` or `skipped`. On `blocked` it stays draft and the user is asked.

### Worker reports

Each worker finishes its disk writes, then delivers exactly one of these through its native
report operation (`spawn-details.md` § Report return). The orchestrator routes off the first line.

| Worker                 | Report                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| implementer, initial   | `implementation done — draft PR <url>, commits <shas>` + mergeability line                                               |
| implementer, fix-round | `fix-round <K> done — <N> fixed, <M> not fixed, commits <shas>, pushed` + mergeability line                              |
| reviewer, internal     | `round <K> clean` (then one line per accepted limitation) or `round <K> dirty — <M> fix findings in review-round-<K>.md` |
| reviewer, external     | `nothing-new`, `event <file> classified — <P> fix, <Q> decline, <R> escalate`, `pr merged`, or `pr closed`               |
| review-loop            | `triggered`, `escalating`, or `done: <passed\|blocked>` — shapes in `references/communication.md` § #2b                  |
| any stage worker       | `ESCALATING — see events/<iso>-escalation.md, decision needed on <X>`                                                    |

- **Mergeability line** (implementer, both modes):
  `mergeability: <mergeable> / <mergeStateStatus> at <head-sha>`, from
  `gh pr view --json mergeable,mergeStateStatus,headRefOid` after the last push. The implementer
  never reports `CONFLICTING`: it merges the base, re-runs verify, pushes, and checks again.
  `UNKNOWN` is retried under a bound and reported as-is if it never settles.
- **`clean <head-sha>`** (reviewer, external): `nothing-new`, or a classification with zero `fix`
  and zero `escalate`, gains `; clean <head-sha>` — the pipeline has nothing open at that head. It
  is a prompt for the orchestrator's merge-eligibility check, not a verdict on merge readiness; the
  reviewer reads no merge state and no review decision.

### Ownership

- **Workers never merge and never flip ready.** The orchestrator alone runs `gh pr ready` (after the
  pre-ready gate) and `gh pr merge` (after its own eligibility check, per `Merge policy`).
- **Live-worker ledger, one per pipeline.** The orchestrator tracks, per role, the live worker's
  name and native handle, its state (working, idle, waiting on an escalation, reported) and the next
  counter, in its own context.
