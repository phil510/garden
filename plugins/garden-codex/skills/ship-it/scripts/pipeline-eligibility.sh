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
Usage: pipeline-eligibility.sh --worktree <abs-path> [--branch <name>] [--wait]

Branch defaults to whatever <worktree>/.ship-it/active names. The PR is the
one in workflow.md's `PR` field.

--wait re-reads every 30 seconds while the result is `settling`, for up to 30
minutes. Run it as a background command.

Prints JSON: result, head, no_ci, timed_out, conditions{}.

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
  checks       every check passed or was skipped. No checks at all is
               settling, unless no_ci.

no_ci is true when a mergeable PR has no checks, the repo has no Actions
workflows, and the head was pushed at least 10 minutes ago; checks is then
ok, with no CI behind it.

timed_out is true when --wait gave up with the result still `settling`.

A gh or parse failure exits 2 with no JSON.
EOT
}

WORKTREE='' BRANCH_ARG='' WAIT=''
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="${2-}"; shift 2 ;;
    --branch) BRANCH_ARG="${2-}"; shift 2 ;;
    --wait) WAIT=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; usage_die "unknown argument: $1" ;;
  esac
done

resolve_pipeline "$WORKTREE" "$BRANCH_ARG"
resolve_pr

# shellcheck disable=SC2016  # GraphQL variables, not shell ones
THREADS_QUERY='query($o:String!,$r:String!,$n:Int!,$endCursor:String){
  viewer{login}
  repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$endCursor){
    pageInfo{hasNextPage endCursor}
    nodes{isResolved comments(last:1){nodes{author{login} url fullDatabaseId}}}}}}}'

# Set NO_CI. Having no checks yet looks the same as having no CI, and guessing wrong either merges
# untested code or waits forever.
read_no_ci() {
  local view="$1" head workflows pushes pushed
  NO_CI='false'
  jq -e '.mergeable == "MERGEABLE"' <<< "$view" > /dev/null || return 0
  [ "$(jq -r '.state' <<< "$CHECKS")" = 'none' ] || return 0
  workflows=$(gh_read api "repos/$PR_OWNER/$PR_REPO/actions/workflows" | jq -e '.total_count | numbers') \
    || die 'could not count Actions workflows'
  [ "$workflows" -eq 0 ] || return 0
  head=$(jq -r '.headRefOid' <<< "$view")
  pushes=$(gh_read api -X GET "repos/$PR_OWNER/$PR_REPO/activity" \
    -f "ref=refs/heads/$(jq -r '.headRefName' <<< "$view")") || die 'could not read the branch activity'
  pushed=$(jq -r --arg head "$head" '[.[] | select(.after == $head) | .timestamp] | max // empty' <<< "$pushes") \
    || die 'could not parse the branch activity'
  pushed=$(iso_to_epoch "$pushed")
  if [ -n "$pushed" ] && [ $(($(date +%s) - pushed)) -ge 600 ]; then NO_CI='true'; fi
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

evaluate() {
  local view pipeline threads handled head_after
  view=$(gh_read pr view "$PR_URL" --json \
    state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,headRefOid,statusCheckRollup) \
    || die "gh pr view failed for $PR_URL"
  read_checks "$view"
  read_no_ci "$view"
  pipeline=$("$HERE/pipeline-status.sh" --worktree "$WORKTREE" --branch "$BRANCH") \
    || die 'pipeline-status.sh failed'
  threads=$(gh_read api graphql --paginate -F "o=$PR_OWNER" -F "r=$PR_REPO" -F "n=$PR_NUMBER" \
    -f "query=$THREADS_QUERY") || die 'could not read the review threads'
  handled=$(handled_comments) || die 'could not read the event files'
  threads=$(jq -cs --argjson handled "$handled" 'if length == 0 then error("no response") else
      [ .[] | .data.viewer.login as $me
        | .data.repository.pullRequest.reviewThreads.nodes[]
        | select(.isResolved | not) | .comments.nodes[0]
        | select(.author.login != $me)
        | select((.fullDatabaseId | tostring) as $id | $handled | index($id) | not) | .url ] end' <<< "$threads") \
    || die 'could not parse the review threads'
  head_after=$(gh_read pr view "$PR_URL" --json headRefOid) || die "gh pr view failed for $PR_URL"

  RESULT=$(jq -cn --argjson v "$view" --argjson checks "$CHECKS" --argjson no_ci "$NO_CI" \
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
      checks: (if $checks.state == "passed" or $no_ci then ok
        elif $checks.state == "none" then settling("no checks reported")
        elif $checks.state == "pending" then settling({pending: $checks.pending})
        else action({failed: $checks.failed, cancelled: $checks.cancelled}) end)
    } as $c
    | [$c[].status] as $s
    | { result: (if any($s[]; . == "action") then "action"
          elif any($s[]; . == "settling") then "settling" else "pass" end),
        head: $v.headRefOid, no_ci: $no_ci, timed_out: false, conditions: $c }') \
    || die 'could not evaluate the readings'
}

start=$(date +%s)
while :; do
  evaluate
  [ -n "$WAIT" ] && [ "$(jq -r '.result' <<< "$RESULT")" = 'settling' ] || break
  if [ $(($(date +%s) - start)) -ge 1800 ]; then
    RESULT=$(jq -c '.timed_out = true' <<< "$RESULT")
    break
  fi
  sleep 30
done
printf '%s\n' "$RESULT"
