---
name: message-session
description: >-
  Send a brief, question, report, or handoff to another Codex garden session, including a peer
  you started or the session that briefed you. Use when a recipient is given as a tmux name
  (`garden-3`), a garden session id or a session name, when the user says "message that session",
  or when dispatching work after garden new.
---

# Messaging another garden session

A garden peer has its own conversation. Address it through garden, which follows the peer across a
`/clear`, rather than through its Codex conversation. Native subagents in this conversation use the
collaboration tools exposed by this harness instead; their handles are not garden ids.

## Decide whether to send

Send a message only if it changes what the recipient does next. Each one takes a
turn from that session and stays in its context for the rest of the run, so a
stream of short ones costs more than it tells and buries the one that needed a
decision. Briefs, answers and findings the recipient needs meet that test. So do:

- **A handoff**: a result the recipient can now use, review or merge, or a
  completion or cleanup it is waiting on to reuse or close you. Send one report,
  about the state you are handing over, when the recipient can act on it.
- **A blocker, or a decision you need from it.** Send it promptly, since your work
  is stopped until it answers. A failure you can fix yourself isn't one unless it
  changes the plan.
- **A failure that undoes something you handed over**, such as main's CI breaking
  after a merge. The recipient is building on a result that no longer holds, even
  if you are already fixing it.
- **Anything asked for**: a message your user tells you to send, or progress or
  a delivery confirmation the recipient requested.

Starting work, pushing, CI starting or passing, and acknowledging a message
don't meet the test on their own. Put what a later reader would need in your
notes. The same test applies to what arrives: a duplicate, or news about a
revision already replaced, needs no reply and no mention to your user.

## Resolve the recipient

Call a session by its tmux name (`garden-3`) wherever a person or a peer will read it: it is short,
and it stays put while the session runs. Store its Garden UUID for anything you keep, because a tmux
name can be reused once its session is gone and a resume can assign a new one. Resolve either one
again at each send.

```sh
garden resolve <session>          # a tmux name, Garden UUID, or exact session name
garden resolve <session> --json   # also id, tmuxName, cwd and status
```

It confirms the session can take a message and says to use `garden send`, which accepts the same
targets. Matching is exact. Only exit `0` permits a send:

- **2 — not found.** No garden session has that exact tmux name, UUID or session name. Check it
  against `garden ls`.
- **3 — ambiguous.** The candidates are on stderr with their UUIDs. Ask which, or use the UUID you
  stored; never pick one.
- **4 — found but unreachable.** The session has exited; stderr says how to resume it.
- **1 — anything else**, such as the garden server not running. Relay the message on stderr.

A display title, a native Codex id, or a name from another harness is not a target. Stay in the
Codex instance selected by the inherited `GARDEN_*` environment. When replying to a peer, use the
Garden UUID in the `[Message from session …]` header. The `[Message from external shell]` header
identifies a send without a peer reply address.

A misrouted note is worse than an undelivered one: the session that needed the information never
gets it, and a bystander acts on instructions meant for someone else. Cwd and recency only narrow
the candidates, since several live sessions usually share a repo. So when a target doesn't resolve,
report that instead of nominating the closest match.

## Write the note so it survives the trip

The recipient shares none of your context — not the conversation, not the file
in front of you, not the reasoning that got here. It reads the note cold,
mid-task, in another repo. So "let's fix this upstream", which is perfectly
clear where you are, is unactionable there.

But standing alone means the recipient can act without coming back to ask you,
not that the note carries everything it will need. Reading it as the second
thing turns a note into a pasted file, which both windows then carry for the
rest of the run — and the recipient opens the file anyway for the part you left
out. Point instead, and say why to look. Provenance decides this, not length:

- **It already exists somewhere the recipient can open** — a file, a PR, an
  issue, a commit, a run's state file. Point at it however small the excerpt
  would be, and don't summarize it either: a summary is the file in your words,
  which the recipient reads and then opens the original to check. The reason to
  look is one line — "`/Users/dev/api/docs/plans/x.md` §3 — its retry budget
  contradicts your task 4". File paths absolute, PRs, issues and commits
  repo-qualified: the recipient is in another worktree, often another repo,
  where your relative path resolves to nothing or to the wrong file.
- **It doesn't exist yet and it's substantial** — write it down, then point.
  Having nothing to cite is where pasting starts. What earns a file is what the
  recipient can't regenerate; output it could get by running the command itself
  is a command, not an artifact.
- **It doesn't exist yet and it's small** — just say it. A file for three
  original lines is its own overhead.

A brief is where this bites hardest, because nearly everything a brief wants to
say already exists: the issue, the plan, the acceptance criteria, the repo's
own docs. What is new in a brief is the direction — what to do, where, under
what policy, and what to report to whom — and that is what it carries. The
rest is pointers. Give the session to report to by tmux name and Garden UUID,
even when it is you: the peer can't derive either, and the UUID still resolves
if the name changes. `garden resolve "$GARDEN_SESSION_ID" --json` prints yours.

Everything after the brief — handoffs, blockers, answers, relayed decisions — is
a few lines: what happened, where to look, and what you need back, if anything.
Quote a decision rather than glossing it, and name a finding with identifiers
the recipient can act on — paths, symbols, error text, ticket ids, which repo
hit it. A handoff, in full:

> #142 ready to merge — PR helloextend/garden#170 at `3f2a91c`: checks green,
> approved, no unresolved threads. Needs your merge decision.

Both shapes are shorter than they feel while writing, because you hold the
whole picture and the recipient needs only the part that changes what it does
next.

## Send

Pass the message as one argument, using the execution tool's argument support or safe shell
quoting. Do not interpolate untrusted text into shell code.

```sh
garden send <session> '<message>'
```

A successful send confirms transport acceptance. A pending session uses its launch path for the
first prompt and a bound session enqueues against its current conversation. Use a reply or
independently verified state to confirm the peer acted. A dead or unknown recipient, or an
unavailable server, is a failure to report and resolve. Never redirect to a nearby peer.

When your user asked for the message, or it couldn't be delivered, tell them what
you sent and to which session, by tmux name — routing is the part they cannot see, and they may
know the recipient is wrong. Other sends are the mechanics of a larger job, and
narrating them hides the updates your user has to act on.
