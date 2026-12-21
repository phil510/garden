# Event routing

Once internal review is clean, garden's PR watch is what wakes you: each digest is one
digest line naming what changed since the last poll — `#241 o/r: [digest 3f9a1c0b7d2e]
2 reviews (alice), 3 comments, checks failed: build, merge conflict`, ending in `merged` or
`closed` when the PR is done. The line is a pointer, never content, and may arrive twice; the
`watch-pr` skill covers the mechanism.

Two things a digest never tells you: that checks have **passed**, and that the PR has become
mergeable. The watch's default kinds don't report passing checks. That's why § Checks wait exists.

## Codex transport ownership

Before registering a watch, read `${SKILLDIR}/../watch-pr/SKILL.md` for the transport contract.
From the intended Garden pane, inspect `garden ls --json` for this `GARDEN_SESSION_ID` and the
live-process ledger. Reuse an already-connected session forwarder; never start a second one.
Otherwise start `garden events --follow --forward-to-session` as an owned long-running shell
command with a retained process handle and stderr. Keep this command in the orchestrator, not a
nested worker, because workers inherit the pane's session id. Do not pipe stdout mode into send.

Record the handle, current session/instance identity, command identity and ownership (started
here or reused) in the live ledger and an ordinary `> NOTE <iso> — orchestrator: ...` annotation
in `workflow.md`; record replacement or stopping the same way. This uses the existing run file,
not a new state format. A saved handle is a recovery hint, not proof that its process still exists.

Register the watch with the existing ship-it default kinds, then confirm both that
`garden watches --json` lists it active and that this session has `pipeConnected: true` in
`garden ls --json`. Only then report the watch started and enter the ready/watch stages. If the
transport cannot be kept alive or its ownership is uncertain, report the block and retain the
pipeline; do not substitute a GitHub polling loop for the digest transport.

On compaction or resume, inspect the recorded handle and current connection before restarting.
Reuse a live connected transport. In a fresh runtime, reconcile the saved process identity before
starting another; do not kill a process merely because an old handle names it. If disconnected,
inspect the owned task/stderr and restart only after the previous forwarder is confirmed stopped.
Then re-register the watch as needed, restoring ignore flags, and repeat both connection checks.
`/clear` may have ended watches even when the forwarder survives. A dead or uncertain transport
never counts as passive watching; surface that block without changing the pipeline policy.

At finish, abort or user opt-out, end this pipeline's watch (`garden unwatch` if still active).
Stop and collect the forwarder only if this run owns it and no other active watch needs it. A
reused transport, or one still serving other watches, belongs to the session's remaining work:
retain it and record its owner/handle in the completion summary. Distinguish that intentional
retention from a pipeline worker or command whose shutdown is uncertain. If a retained transport
has its working directory in this worktree, hand it to its continuing owner and move/restart it
outside the worktree before removal; otherwise keep the worktree. Never stop unrelated processes.

## Digest routing

Route off the line alone. Reading the PR to decide what the digest means is the job of whoever you
hand it to, and doing it yourself spends your context on text that worker is about to read anyway.

| Digest                                  | Action                                                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ends in `merged`                        | SKILL.md's finish step, at once, even with a round in flight. Barrier — no further routing.                                                                             |
| ends in `closed`                        | SKILL.md's abort path (`--status aborted`), at once; leave branch, worktree, commits and PR intact. Barrier — no further routing.                                       |
| anything else, while a review loop runs | Wake with the native follow-up operation, delivering the line verbatim to that pipeline's review-loop worker, and defer what it doesn't own (§ During the review loop). |
| anything else, otherwise                | Fresh reviewer in external mode with `${PR_URL}` and the line as `${DIGEST}`.                                                                                           |

"While a review loop runs" means the brief names a loop and `pipeline-status.sh` reports
`review_loop.outcome` as `pending` or `running`. With the loop `skipped`, every non-terminal digest
goes to a reviewer from the start.

Non-terminal digests are routed one at a time. One that arrives while a review or fix round
is in flight waits until that round has reported, then gets a fresh reviewer like any other. The
reviewer diffs against everything already in `events/`, so a queued digest whose activity a later
round absorbed comes back `nothing-new`.

The reviewer reads the items behind the digest with `garden digest`, skips any already recorded in
`events/`, writes one `events/<iso>-activity.md` for the rest, and classifies. Its report is one of:

- `nothing-new` — a duplicate digest, or only our own replies and commits. No event file. A wasted
  spawn on our own echo is the accepted cost of not filtering it here.
- `event <file> classified — P fix, Q decline, R escalate` — route per § Dispositions. Zero findings
  is valid: activity that needed no action (an approval, a bot heartbeat) is still recorded so the
  next intake doesn't see it as new.
- `pr merged` / `pr closed` — the PR was already done when the reviewer read it (most often on a
  resume). Finish or abort, as for the matching digest.

Either of the first two may end `; clean <head-sha>` (Contract § Worker reports): nothing is open
for the pipeline at that head. Go to SKILL.md's merge-eligibility step. The reviewer doesn't judge
merge readiness — it reads no merge state and no review decision — so `clean` is a prompt to check,
not a verdict.

## During the review loop

While the loop runs, the review-loop worker owns the bot's threads, and a reviewer classifying the
same comments would be a second writer on them. So the worker gets every non-terminal digest and
acts only on the bot's review; the rest of the line waits. For each `checks failed` or
merge-conflict segment, and each review by an author other than the bot's login (the worker's
`triggered` names it), append
`> NOTE <iso> — orchestrator: deferred to post-loop triage: <segment> (digest <id>)`.

When the loop ends — `passed` or `blocked` — and `workflow.md` has any such note, spawn one external
reviewer with `${DIGEST}` `none`, which reads the PR's current state rather than replaying each
digest, because the loop's own commits may already have cleared a failure. Comment authors aren't
on the line, so a human comment during the loop is seen only if something else prompts that read —
accepted, since nobody is asked to review a draft.

## Checks wait

Run one after the ready flip and after every later fix round, even one that pushed nothing. It's what
notices a PR going green — without it, a PR whose last check passes with no other activity sits
mergeable and nobody acts.

Check mergeability first (`gh pr view <url> --json mergeable`): a conflicting PR often gets no CI
run at all, so `gh pr checks` reports "no checks" and a wait on it either stalls or misreads the
repo as having no CI. `CONFLICTING` is a fix round (§ Dispositions), not a wait. `UNKNOWN` means
GitHub is still computing; re-query under a bound.

Then run the bounded loop below with the shell tool and retain its process handle. Continue it
with the tool's wait operation until completion, checking worker messages and digests between
waits (`spawn-details.md` § Process waits). `gh pr checks` has no timeout flag and `timeout`
isn't on stock macOS, so the deadline is a loop of its own. `gh pr checks` exits 8 while pending.

After the ready flip, set `since` to the flip time. The head hasn't moved, so `gh pr checks` still
shows the runs that finished while the PR was draft — often all passing or skipped — and would exit
0 before the runs that ready triggers have registered. The first loop waits, up to three minutes,
for a check started after the flip; if none appears, the draft-time results are the CI this head
gets. After a fix round, leave `since` empty.

```bash
since=''   # the flip time after the ready flip; empty after a fix round
end=$(( $(date +%s) + 1800 )); grace=$(( $(date +%s) + 180 ))
while [ -n "$since" ] && [ "$(date +%s)" -lt "$grace" ]; do
  gh pr checks <url> --json startedAt --jq "any(.[]; .startedAt >= \"$since\")" 2>/dev/null \
    | grep -q true && break
  sleep 15
done
while :; do
  gh pr checks <url> > /dev/null 2>&1; rc=$?
  [ "$rc" -ne 8 ] && break
  [ "$(date +%s)" -ge "$end" ] && { rc=timeout; break; }
  sleep 30
done
echo "checks-wait rc=$rc"; gh pr checks <url> --json name,bucket 2>&1 || true
```

When it exits, read the result:

- **rc 0** — every check passed. Go to SKILL.md's merge-eligibility step.
- **rc 1 with failing checks** — a digest reporting the failure will reach a reviewer anyway; don't
  dispatch from the wait as well. A check §5 records as deferred by the user is already decided and
  needs no fix round. If the last fix round left the failure alone, its digest has already come and
  no other will: tell the user which check is still failing.
- **rc 1 with `no checks reported on the '<branch>' branch`** — not a failure: either the repo has
  no CI or nothing has reported yet. The merge-eligibility step tells those apart; don't conclude
  either here.
- **`timeout`** — checks still pending at the deadline. Tell the user which are still pending rather
  than waiting silently.

A new wait supersedes a running one: ignore the old one's result.

The merge-eligibility step's **re-check wait** is this loop with a different probe: re-read
`gh pr view <url> --json mergeStateStatus` and `gh pr checks` each pass, and exit once neither is
still settling (`UNKNOWN`, `BLOCKED`, or no checks reported) or at the deadline.

## Dispositions

Bot and human comments get the same dispositions:

- `fix` → wake the implementer in `fix-round` mode with the event file; it commits, replies, and
  resolves the conversation. The round's end starts a checks wait. Subject to the **Round cap** below.
- `decline` → nothing to dispatch: the reviewer has already replied with the reason and left the
  conversation open for visibility. An open declined thread doesn't hold the merge.
- `escalate` → the reviewer annotates and sends `ESCALATING`; resolve it (`escalate-resume.md`),
  then message the decision back to that reviewer.

Check failures and merge conflicts collapse to `fix | escalate` — you can't decline a broken build
or a conflict, and no PR reply is posted. A conflict's `fix` is the implementer merging the base
branch and resolving it; it escalates only when the resolution needs a judgment §5 doesn't cover.
On a stacked PR whose brief records the base as on hold, don't dispatch that merge: the base is
about to change, so the resolution would be against code that may not land. Note the conflict and
wait for the hold to lift.

A conflict you found yourself, in a checks wait or the merge-eligibility step, has no event file
yet. Spawn an external reviewer with `${DIGEST}` `none` to record and classify it, so the fix is
counted and audited like any other.

`fix | escalate` is for undecided failures. A check the brief records as deferred by the user is
already decided: a digest whose only failure is that check needs no reviewer, and a reviewer that
meets it alongside other activity records it as deferred without escalating again. To stop the
wakes themselves, add `--ignore-check <name>` to the watch (`watch-pr` covers it) and append
`> NOTE <iso> — orchestrator: PR watch ignores check <name>` — a watch re-created on resume starts
with no ignores, and that note is the only record of them. An `--unignore-check` gets a matching
`PR watch unignores check <name>` note.

**Appeal.** If a new comment follows up on a thread previously classified `decline`, the reviewer
escalates `ambiguity` rather than re-classifying. Human push-back gets human attention, not a
second automated decline.

**Sequencing.** The reviewer classifies **all findings in one event in one invocation**. All clean
(`fix` / `decline`) → dispatch every `fix` finding as one fix round. Any `escalate` →
the reviewer reports without dispatching; once the decision is in, it re-classifies and reports,
and only then do you dispatch. No partial dispatch: with three fixes and one escalate, the fixes
wait for the decision, which keeps ordering deterministic.

**Round cap.** Three fix rounds run after the ready flip without asking; the next one goes to the
user first. Findings that keep arriving on a PR that already passed review usually mean the design
is wrong somewhere, and another patch hides that instead of fixing it. So when a classification
carries `fix` findings and `pipeline-status.sh` reports `post_ready_fix_rounds` of 3 or more, wake
nobody unless §5 already waives the cap:

1. Write `events/<iso>-escalation.md` (`escalate-resume.md` § Escalation event shape) with
   `**Reason:** external_round_cap` and the activity file as `**Artifact:**`, and append
   `> ESCALATED <iso> — orchestrator: external_round_cap; see events/<iso>-escalation.md`.
2. Page the user with what the rounds had in common, not only the newest findings, and raise
   `garden alert` right away (`alert` skill), as for a merge page.
3. Until they answer, hold every non-terminal digest, so one decision doesn't turn into two pages.
4. Record the answer as for any escalation (Resolution block, `> RESOLVED`), clear the alert, and
   carry it out yourself:
   - **Continue** → run that fix round. The next one asks again, unless the user waives the cap: a
     one-line §5 edit, `external fix rounds uncapped (user, <iso>)`.
   - **Rework** → edit the brief if its scope changed, wake the implementer with the activity file
     and the Resolution, then run an internal review of the result (SKILL.md step 3): a changed
     design hasn't been reviewed yet.
   - **Stop** → SKILL.md's abort path, which leaves the branch and PR in place.
   - **Anything else**, such as declining the findings → a fresh external reviewer with the activity
     file as `${EVENT_FILE}` and the decision in its opener, to re-classify it. Run whatever `fix`
     findings it leaves without asking again; the user has already decided this batch.

Fix rounds the user asked for (`brief.md` § Mid-pipeline user concerns) live in round files and
don't count.

**Stop is a barrier.** Once a digest ends in `merged` or `closed`, all routing ceases, without
waiting behind a round in flight: nothing that round produces can still land usefully — an
implementer woken next would push to a merged branch — and waiting keeps the `active` lock held on a
finished pipeline. The in-flight worker's report, when it arrives, isn't dispatched. Anything else
the final digest named, any event file a reviewer wrote but nobody classified, any classified `fix`
finding no fix round picked up, and the late report's findings go in the completion summary under
**"Unrouted at stop"**, with what the source gives: the final digest only its counts, authors and
digest id (`garden digest <id>` lists the items), an event file or report its findings and path.
`pipeline-finish.sh` reports the event files it can see as `unrouted_candidates` — it derives them,
so verify before quoting them to the user.

## Event file lifecycle

One file per reviewer intake of new PR activity, appended in place from detection to resolution.
The reviewer's role prompt owns the file's shape.

```
Reviewer (external) fetches what's new → writes the event file
   │
   ▼
Reviewer appends its classification section
   │
   ▼
decline: reviewer posts a reply → records reply_id
escalate: escalate-resume.md; the escalation event gets a Resolution block
   │
   ▼
Orchestrator reads the counts → any fix findings → wakes the implementer
   │
   ▼
Implementer fixes → replies → resolves conversations → appends a Fix round section
   │
   ▼
Lifecycle complete; the file is the permanent audit trail
```

- **Self-maintaining dedup.** Every observed or generated id lands in one of the id sections; the
  next intake scans and skips.
- **Linear audit trail.** One file tells the whole story of one external event — findings,
  reasoning and resolutions live only there.
- **Atomic writes.** Each append is a full-file rewrite via atomic rename.
- **Crash windows are accepted.** Some records and the actions they describe are separate writes —
  a classification and its replies, a push and its fix-round marker — so a worker dying
  between them can drop a reply or repeat a fix, and nothing reconciles that.
- **The findings-section shape is the implementer's input contract.** Both `events/<iso>-<kind>.md`
  and `review-round-<k>.md` expose it — `Disposition: fix`, `Severity`, `Location`, `Issue`,
  `Failure scenario` — one contract, two sources.
