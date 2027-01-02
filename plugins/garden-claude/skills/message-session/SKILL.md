---
name: message-session
description: >
  Use when sending a message, note, brief, question, report, or handoff to
  another Claude Code session — any session outside your own process, whether or
  not you started it. Triggers include "send a note to the agent in session
  <uuid>", "message <session-name>", "tell the session working on X", "ask the
  other session about this", "forward this upstream to that session", "let the
  CDK session know", a bare tmux name (`garden-3`), session name or id
  accompanied by any intent to contact it, and every case where the recipient
  was given as a name or id rather than confirmed against ListAgents. Also
  covers dispatching a brief to a session you launched yourself, reporting back
  to the session that briefed you, and looking up a session's working directory.
  It carries what a note must say to be actionable cold, and what belongs in a
  file the recipient can open instead. Resolve the address with `garden resolve`
  before calling SendMessage rather than reusing a name you remember — Claude
  Code renames sessions as they run, so an old name can stop working, and a
  guessed one can deliver to a real but unintended session with no error.
---

# Messaging another session

This is for any Claude Code session outside your own process — another window on
this machine, a peer you launched yourself. Whether you started it makes no
difference, because the name that addresses it is assigned by that process and
can change while it runs. Only in-process subagents and
teammates arrive with names you already have; those you message directly.

Sending has three parts: get a valid address, write a note that stands on its
own, then call `SendMessage`. The address step is the one that silently goes
wrong, so it is mechanical here.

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

## 1. Resolve the address

Call a session by its tmux name (`garden-3`) wherever a person or a peer will read it: it is short,
and it stays put while the session runs. Store its Garden UUID for anything you keep, because a tmux
name can be reused once its session is gone and a resume can assign a new one. Resolve either one
again at each send. Given only a description ("the CDK session"), look for it in
`garden ls --json --live` by title, cwd and recap, and in `ListAgents`; ask if more than one fits.

Only `ListAgents` shows that a session is running outside garden, such as in a plain terminal: garden
lists it as `dead` with no tmux name, or not at all. Take its name from there, and confirm its
directory is the one you mean.

```bash
garden resolve <session>          # a tmux name, Garden UUID, or exact Claude session name
garden resolve <session> --json   # also id, tmuxName, cwd and status
```

It prints the name `SendMessage` delivers to right now. That is the session's Claude Code name, which
can change as it runs, so use it for this one send; don't keep it or quote it. On any
exit but `0`, follow "When resolution fails" before sending.

A misrouted note is worse than an undelivered one: the session that needed the information never
gets it, and a bystander acts on instructions meant for someone else. Cwd and recency only narrow
the candidates, since several live sessions usually share a repo. So when a target doesn't resolve,
report that instead of nominating the closest match.

## 2. Write the note so it survives the trip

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

## 3. Send

Pass the printed name to `SendMessage({to: "<name>"})`.

When your user asked for the message, or it couldn't be delivered, tell them what
you sent and to which session, by tmux name — routing is the part they cannot see, and they may
know the recipient is wrong. Other sends are the mechanics of a larger job, and
narrating them hides the updates your user has to act on.

## When resolution fails

- **2 — not found.** No garden session has that exact tmux name, UUID or Claude name. Check
  `garden ls`: a killed session loses its tmux name, so resolve it by UUID, and garden drops a dead
  session 30 days after its last activity. If it may be running outside garden, check `ListAgents`.
- **3 — ambiguous.** The candidates are on stderr. Ask which, or use the UUID you stored; never pick
  one. One marked `outside garden` is shown without a UUID; address it from `ListAgents`.
- **4 — found but unreachable.** stderr says why. If it isn't running in garden, look in `ListAgents`
  for the `sessionName` that `garden ls --json` shows for its UUID. Do this before calling it exited
  or resuming it: resuming a session that runs outside garden leaves two processes writing one
  transcript. If another live session shares its Claude name, send to `<name> [ref]`, from the
  `ListAgents` row showing its tmux name.
- **1 — anything else**, such as the garden server not running. Relay stderr. A session outside
  garden doesn't need the server; address it from `ListAgents`.
