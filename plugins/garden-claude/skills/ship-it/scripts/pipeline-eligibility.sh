#!/usr/bin/env bash
# Report whether the pipeline's PR meets the merge conditions that GitHub and the state dir can show.
#
# Read-only: it never merges.
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=_common.sh
. "$HERE/_common.sh"

usage() {
  cat <<'EOT'
Usage: pipeline-eligibility.sh --worktree <abs-path> [--branch <name>]

Branch defaults to whatever <worktree>/.ship-it/active names. The PR is the
one in workflow.md's `PR` field.

Prints JSON: result, head, no_ci, conditions{}. It reads once, apart from up to
a minute of retries while GitHub computes mergeability.

result is `action` if any condition needs action, else `settling` if any is
still settling, else `pass`. It covers only the conditions below. It can't
see a worker that is mid-round, so `pass` alone doesn't clear the merge.

Each condition has a status (ok | settling | action) and a detail (null when
ok):
  pr           open and not draft.
  merge_state  mergeStateStatus is CLEAN. UNKNOWN, BLOCKED and UNSTABLE are
               settling; anything else is action. UNSTABLE means a check
               failed or is unfinished, and a failure is action under
               checks. CLEAN already reflects a required approval; on an
               unprotected repo it says nothing about review or CI.
  head         the head didn't move during the reading.
  pipeline     no open escalation, no unclassified activity event, no `fix`
               finding without a fix round (from pipeline-status.sh).
  threads      no unresolved review thread whose last comment is someone
               else's, until a reviewer classifies that comment (its id is
               under Observed IDs in a classified event). detail lists
               those comments' URLs. A declined thread that ends with our
               reply doesn't count.
  checks       every check passed or was skipped. For 3 minutes after the head
               was pushed or the PR was marked ready, whichever is later, it
               is settling whatever the checks say: some may not have
               registered, and the rest may be left from the draft. After
               that, a failed check is action even while others are pending,
               pending checks are settling, a cancelled check is action once
               nothing is pending, and no checks at all is settling unless
               no_ci. detail names every check that hasn't passed, so a
               failure doesn't hide one still running: {reason: recent |
               failed | pending | cancelled | none, failed[], cancelled[],
               pending[], overdue}. overdue means still pending 30 minutes
               after that same time, or none after 10.

no_ci is true when a mergeable PR has no checks 10 minutes after that time and
the repo has no Actions workflows; checks is then ok, with no CI behind it.

A gh or parse failure exits 2 with no JSON.
EOT
}

WORKTREE='' BRANCH_ARG=''
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="${2-}"; shift 2 ;;
    --branch) BRANCH_ARG="${2-}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; usage_die "unknown argument: $1" ;;
  esac
done

# Resolve the pipeline's PR into PR_URL, PR_OWNER, PR_REPO and PR_NUMBER.
resolve_pr() {
  command -v gh > /dev/null 2>&1 || die 'gh not found'
  command -v jq > /dev/null 2>&1 || die 'jq not found'
  [ -f "$WORKFLOW" ] || die "no workflow.md for branch '$BRANCH': $WORKFLOW"
  PR_URL=$(workflow_field "$WORKFLOW" 'PR')
  local pattern='^https://[^/]+/([^/]+)/([^/]+)/pull/([0-9]+)$'
  [[ "$PR_URL" =~ $pattern ]] || die "no PR URL in $WORKFLOW: '$PR_URL'"
  PR_OWNER=${BASH_REMATCH[1]} PR_REPO=${BASH_REMATCH[2]} PR_NUMBER=${BASH_REMATCH[3]}
}

# Run gh, passing on its stderr only when it fails: gh adds hints for agents to stderr on every read
# of an open PR, and stderr here means an error.
gh_read() {
  local err rc=0
  err=$(mktemp) || return 1
  gh "$@" 2> "$err" || rc=$?
  if [ "$rc" -ne 0 ]; then cat "$err" >&2; fi
  rm -f "$err"
  return "$rc"
}

# Read the PR's checks into CHECKS: {state, failed[], cancelled[], pending[]}. An empty rollup in VIEW
# is the state `none`, where `gh pr checks` would only exit 1 with a message. A failure outranks a
# pending check, and a pending one a cancelled one, since a cancelled run is often being replaced.
read_checks() {
  local count raw='[]'
  count=$(jq -e 'if has("statusCheckRollup") then .statusCheckRollup // [] | length
                 else error("no statusCheckRollup") end' <<< "$VIEW") || die 'could not read the check rollup'
  if [ "$count" -gt 0 ]; then
    raw=$(gh_read pr checks "$PR_URL" --json name,bucket) || die "gh pr checks failed for $PR_URL"
  fi
  CHECKS=$(jq -cn --argjson c "$raw" '
    def named($b): [$c[] | select(.bucket == $b) | .name];
    { failed: named("fail"), cancelled: named("cancel"), pending: named("pending") }
    | .state = (if ($c | length) == 0 then "none"
        elif .failed != [] then "failed"
        elif .pending != [] then "pending"
        elif .cancelled != [] then "cancelled"
        elif all($c[]; .bucket == "pass" or .bucket == "skipping") then "passed"
        else error("unknown check bucket") end)') || die 'could not parse gh pr checks output'
}

# Set VIEW to the PR as GitHub has it. GitHub works out mergeability only when asked, so a first
# read is often UNKNOWN; give it a minute.
read_view() {
  local try
  for try in 1 2 3 4 5 6 7; do
    VIEW=$(gh_read pr view "$PR_URL" --json \
      state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,headRefOid,statusCheckRollup) \
      || die "gh pr view failed for $PR_URL"
    jq -e '.state == "OPEN" and .mergeStateStatus == "UNKNOWN"' <<< "$VIEW" > /dev/null || return 0
    [ "$try" -eq 7 ] || sleep 10
  done
}

# shellcheck disable=SC2016  # GraphQL variables, not shell ones
THREADS_QUERY='query($o:String!,$r:String!,$n:Int!,$endCursor:String){
  viewer{login}
  repository(owner:$o,name:$r){pullRequest(number:$n){
    timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}
    reviewThreads(first:100,after:$endCursor){
    pageInfo{hasNextPage endCursor}
    nodes{isResolved comments(last:1){nodes{author{login} url fullDatabaseId}}}}}}}'

# Set AGE: the seconds since the head was pushed or the PR was marked ready, whichever is later. Both
# start checks, and the PR watch counts from no earlier, so a reading too recent to trust is always
# followed by the watch's report.
read_age() {
  local head pushes pushed ready
  head=$(jq -r '.headRefOid' <<< "$VIEW")
  pushes=$(gh_read api -X GET "repos/$PR_OWNER/$PR_REPO/activity" \
    -f "ref=refs/heads/$(jq -r '.headRefName' <<< "$VIEW")") || die 'could not read the branch activity'
  pushed=$(jq -r --arg head "$head" '[.[] | select(.after == $head) | .timestamp] | max // empty' <<< "$pushes") \
    || die 'could not parse the branch activity'
  pushed=$(iso_to_epoch "$pushed")
  [ -n "$pushed" ] || die "no push of $head in the branch activity"
  ready=$(jq -rs '[.[].data.repository.pullRequest.timelineItems.nodes[].createdAt] | max // empty' <<< "$THREADS") \
    || die 'could not parse the ready-for-review events'
  if [ -n "$ready" ]; then
    ready=$(iso_to_epoch "$ready")
    [ -n "$ready" ] || die 'could not parse the ready-for-review time'
    if [ "$ready" -gt "$pushed" ]; then pushed=$ready; fi
  fi
  AGE=$(($(date +%s) - pushed))
}

# Set NO_CI. Having no checks yet looks the same as having no CI, and guessing wrong either merges
# untested code or waits forever.
read_no_ci() {
  local workflows
  NO_CI='false'
  jq -e '.mergeable == "MERGEABLE"' <<< "$VIEW" > /dev/null || return 0
  [ "$(jq -r '.state' <<< "$CHECKS")" = 'none' ] || return 0
  [ "$AGE" -ge 600 ] || return 0
  workflows=$(gh_read api "repos/$PR_OWNER/$PR_REPO/actions/workflows" | jq -e '.total_count | numbers') \
    || die 'could not count Actions workflows'
  if [ "$workflows" -eq 0 ]; then NO_CI='true'; fi
}

# Print a JSON array of the review-comment ids recorded in classified event files.
handled_comments() {
  local f
  for f in "$SHIPITDIR"/events/*.md; do
    if [ -f "$f" ] && grep -q '^## Reviewer classification' "$f"; then
      awk '/^## /{ on = /^## Observed IDs/ } on && sub(/^- review-comment: */, "") { print $1 }' "$f"
    fi
  done | jq -cRn '[inputs]'
}

resolve_pipeline "$WORKTREE" "$BRANCH_ARG"
resolve_pr
read_view
read_checks
pipeline=$("$HERE/pipeline-status.sh" --worktree "$WORKTREE" --branch "$BRANCH") \
  || die 'pipeline-status.sh failed'
THREADS=$(gh_read api graphql --paginate -F "o=$PR_OWNER" -F "r=$PR_REPO" -F "n=$PR_NUMBER" \
  -f "query=$THREADS_QUERY") || die 'could not read the review threads'
read_age
read_no_ci
handled=$(handled_comments) || die 'could not read the event files'
threads=$(jq -cs --argjson handled "$handled" 'if length == 0 then error("no response") else
    [ .[] | .data.viewer.login as $me
      | .data.repository.pullRequest.reviewThreads.nodes[]
      | select(.isResolved | not) | .comments.nodes[0]
      | select(.author.login != $me)
      | select((.fullDatabaseId | tostring) as $id | $handled | index($id) | not) | .url ] end' <<< "$THREADS") \
  || die 'could not parse the review threads'
head_after=$(gh_read pr view "$PR_URL" --json headRefOid) || die "gh pr view failed for $PR_URL"

result=$(jq -cn --argjson v "$VIEW" --argjson checks "$CHECKS" --argjson no_ci "$NO_CI" --argjson age "$AGE" \
  --argjson p "$pipeline" --argjson threads "$threads" --argjson after "$head_after" '
  def ok: {status: "ok", detail: null};
  def settling($d): {status: "settling", detail: $d};
  def action($d): {status: "action", detail: $d};
  {
    pr: (if $v.state != "OPEN" then action("PR is \($v.state)")
      elif $v.isDraft then action("PR is a draft") else ok end),
    merge_state: ($v.mergeStateStatus as $s
      | if $s == "DIRTY" or $v.mergeable == "CONFLICTING" then action("conflicts with the base")
        elif $s == "CLEAN" then ok
        elif $s == "UNKNOWN" then settling("UNKNOWN: GitHub is still computing mergeability")
        elif $s == "BLOCKED" then
          settling("BLOCKED by branch protection; review decision: \($v.reviewDecision // "" | if . == "" then "none" else . end)")
        elif $s == "UNSTABLE" then settling("UNSTABLE: a check failed or is unfinished")
        else action("mergeStateStatus is \($s)") end),
    head: (if $v.headRefOid == $after.headRefOid then ok
      else settling("head moved to \($after.headRefOid) during the reading") end),
    pipeline: ([ ($p.open_escalations[] | "open escalation: \(.)"),
        ($p.events[] | select(.kind == "activity" and (.classified | not)) | "unclassified: \(.file)"),
        ($p.events[] | select(.fix_findings > 0 and (.has_fix_round | not)) | "fix findings with no fix round: \(.file)") ]
      | if . == [] then ok else action(.) end),
    threads: ($threads | if . == [] then ok else action(.) end),
    checks: ($checks.state as $state
      | {reason: $state, failed: $checks.failed, cancelled: $checks.cancelled, pending: $checks.pending,
          overdue: (($checks.pending != [] and $age >= 1800) or ($state == "none" and $age >= 600))} as $detail
      | if $age < 180 then settling($detail + {reason: "recent"})
      elif $state == "passed" or $no_ci then ok
      elif $state == "pending" or $state == "none" then settling($detail)
      else action($detail) end)
  } as $c
  | [$c[].status] as $s
  | { result: (if any($s[]; . == "action") then "action"
        elif any($s[]; . == "settling") then "settling" else "pass" end),
      head: $v.headRefOid, no_ci: $no_ci, conditions: $c }') \
  || die 'could not evaluate the readings'
printf '%s\n' "$result"
