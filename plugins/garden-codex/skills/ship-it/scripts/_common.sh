#!/usr/bin/env bash
# Shared helpers for the ship-it pipeline scripts.
# Sourced, never executed directly.
#
# Exit-code convention across all ship-it scripts:
#   0  success
#   1  usage error
#   2  state error (missing pipeline, missing workflow.md, bad value)
#   3  lock conflict (another pipeline is active)

die() {
  local code="${2:-2}"
  printf 'error: %s\n' "$1" >&2
  exit "$code"
}

usage_die() {
  printf '%s\n' "$1" >&2
  exit 1
}

iso_now() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

# Escape a string as the body of a JSON string literal.
# Escapes backslash, quote, tab and CR; drops other control characters; joins lines with \n.
jesc() {
  printf '%s' "${1-}" \
    | tr -d '\000-\010\013\014\016-\037' \
    | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$(printf '\t')/\\\\t/g" -e "s/$(printf '\r')/\\\\r/g" \
    | awk 'BEGIN { ORS = "" } NR > 1 { print "\\n" } { print }'
}

# Parse an ISO-8601 UTC timestamp to epoch seconds. Empty output on failure.
# Tries GNU date first, then BSD/macOS date.
iso_to_epoch() {
  local iso="$1" out
  [ -n "$iso" ] || return 0 # GNU date reads an empty string as today's midnight
  out=$(date -u -d "$iso" '+%s' 2>/dev/null) || out=''
  case "$out" in
    '' | *[!0-9]*) out=$(date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$iso" '+%s' 2>/dev/null) || out='' ;;
  esac
  case "$out" in
    '' | *[!0-9]*) printf '' ;;
    *) printf '%s' "$out" ;;
  esac
}

human_duration() {
  local s="$1"
  [ -n "$s" ] || { printf 'unknown'; return; }
  printf '%dh%02dm' "$((s / 3600))" "$(((s % 3600) / 60))"
}

# Read a `**Field:** value` line out of workflow.md, trimmed of surrounding whitespace.
workflow_field() {
  local file="$1" field="$2"
  sed -n "s/^\*\*${field}:\*\*[[:space:]]*//p" "$file" | head -n 1 | sed 's/[[:space:]]*$//'
}

# Resolve WORKTREE/BRANCH into SHIPITROOT, LOCK, SHIPITDIR, WORKFLOW.
# Branch falls back to whatever the `active` lock names.
# shellcheck disable=SC2034  # these globals are consumed by the sourcing script
resolve_pipeline() {
  local worktree="$1" branch="${2-}"
  [ -n "$worktree" ] || usage_die 'missing --worktree'
  [ -d "$worktree" ] || die "worktree not found: $worktree"

  SHIPITROOT="$worktree/.ship-it"
  LOCK="$SHIPITROOT/active"

  if [ -z "$branch" ]; then
    [ -f "$LOCK" ] || die "no active pipeline in $SHIPITROOT (pass --branch to target a specific one)"
    branch=$(head -n 1 "$LOCK" | tr -d '\r')
    [ -n "$branch" ] || die "lock file is empty: $LOCK"
  fi

  BRANCH="$branch"
  SHIPITDIR="$SHIPITROOT/$BRANCH"
  WORKFLOW="$SHIPITDIR/workflow.md"
}

# Strip the leading ISO timestamp off an event filename to get its kind.
# Falls back to the whole basename when the name doesn't match the scheme.
event_kind() {
  local base="$1" kind
  kind=$(printf '%s' "$base" \
    | sed -E 's/\.md$//; s/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z?-//')
  printf '%s' "${kind:-$base}"
}

# Count `fix` dispositions under an event file's ## Reviewer classification.
count_fix_findings() {
  awk '/^## Reviewer classification/ { in_c = 1; next }
       /^## / { in_c = 0 }
       in_c && /^\*\*Disposition:\*\*[[:space:]]*fix([[:space:]]|$)/ { n++ }
       END { print n + 0 }' "$1"
}

# Whether a findings file records a finished fix round. A pipeline started by an older plugin
# copy may hold `## Developer round` sections.
has_fix_round() {
  grep -qE '^## (Fix|Developer) round' "$1"
}

# Resolve the pipeline's PR into PR_URL, PR_OWNER, PR_REPO and PR_NUMBER, for scripts that read GitHub.
# shellcheck disable=SC2034  # these globals are consumed by the sourcing script
resolve_pr() {
  command -v gh > /dev/null 2>&1 || die 'gh not found'
  command -v jq > /dev/null 2>&1 || die 'jq not found'
  [ -f "$WORKFLOW" ] || die "no workflow.md for branch '$BRANCH': $WORKFLOW"
  PR_URL=$(workflow_field "$WORKFLOW" 'PR')
  local pattern='^https://[^/]+/([^/]+)/([^/]+)/pull/([0-9]+)$'
  [[ "$PR_URL" =~ $pattern ]] || die "no PR URL in $WORKFLOW: '$PR_URL'"
  PR_OWNER=${BASH_REMATCH[1]} PR_REPO=${BASH_REMATCH[2]} PR_NUMBER=${BASH_REMATCH[3]}
}

# Run gh, passing on its stderr only when it fails. gh adds hints for agents to stderr on each read
# of an open PR, which a polling loop would repeat into its caller's context dozens of times.
gh_read() {
  local err rc=0
  err=$(mktemp) || return 1
  gh "$@" 2> "$err" || rc=$?
  if [ "$rc" -ne 0 ]; then cat "$err" >&2; fi
  rm -f "$err"
  return "$rc"
}

# Read the PR's checks into CHECKS: {state, failed[], cancelled[], pending[], last_started}.
# Takes `gh pr view` JSON holding statusCheckRollup: an empty rollup is the state `none`, where
# `gh pr checks` would only exit 1 with a message. A failure outranks a pending check, and a
# pending one a cancelled one, since a cancelled run is often being replaced.
read_checks() {
  local count raw='[]'
  count=$(jq -e 'if has("statusCheckRollup") then .statusCheckRollup // [] | length
                 else error("no statusCheckRollup") end' <<< "$1") || die 'could not read the check rollup'
  if [ "$count" -gt 0 ]; then
    raw=$(gh_read pr checks "$PR_URL" --json name,bucket,startedAt) || die "gh pr checks failed for $PR_URL"
  fi
  # shellcheck disable=SC2034  # consumed by the sourcing script
  CHECKS=$(jq -cn --argjson c "$raw" '
    def named($b): [$c[] | select(.bucket == $b) | .name];
    { failed: named("fail"), cancelled: named("cancel"), pending: named("pending"),
      last_started: ([$c[].startedAt // empty] | max) }
    | .state = (if ($c | length) == 0 then "none"
        elif .failed != [] then "failed"
        elif .pending != [] then "pending"
        elif .cancelled != [] then "cancelled"
        elif all($c[]; .bucket == "pass" or .bucket == "skipping") then "passed"
        else error("unknown check bucket") end)') || die 'could not parse gh pr checks output'
}
