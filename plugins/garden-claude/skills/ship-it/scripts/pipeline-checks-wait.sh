#!/usr/bin/env bash
# Wait for the PR's checks to finish, and say how they ended.
#
# Runs for up to 30 minutes, so run it as a background command.
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=_common.sh
. "$HERE/_common.sh"

usage() {
  cat <<'EOT'
Usage: pipeline-checks-wait.sh --worktree <abs-path> [--branch <name>]
                               [--since <iso>]

Branch defaults to whatever <worktree>/.ship-it/active names. The PR is the
one in workflow.md's `PR` field.

--since is the ready-flip time (YYYY-MM-DDTHH:MM:SSZ). Checks that finished
while the PR was draft would otherwise read as the result before the runs
that ready triggers have registered. The script waits up to 3 minutes for a
check started at or after that time; if none appears, the draft-time results
are the CI this head gets.

Prints JSON: outcome, mergeable, failed[], cancelled[], pending[].

outcome is one of:
  passed       every check passed or was skipped
  failed       a check failed; others may still be pending
  cancelled    nothing failed or is pending, but a check was cancelled
  none         the PR is mergeable and has no checks: the repo has no CI, or
               nothing has reported yet
  conflicting  the PR conflicts with its base, so CI may never run on it
  timeout      30 minutes passed with checks pending, or with no checks and
               mergeability still UNKNOWN

A gh or parse failure exits 2 with no JSON.
EOT
}

WORKTREE='' BRANCH_ARG='' SINCE=''
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="${2-}"; shift 2 ;;
    --branch) BRANCH_ARG="${2-}"; shift 2 ;;
    --since) SINCE="${2-}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; usage_die "unknown argument: $1" ;;
  esac
done
# `--since` is compared as a string, so any other shape would silently skip or stretch the wait.
case "$SINCE" in
  '' | [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) : ;;
  *) usage_die "--since must look like 2026-01-31T09:00:00Z, got '$SINCE'" ;;
esac

resolve_pipeline "$WORKTREE" "$BRANCH_ARG"
resolve_pr

start=$(date +%s)
while :; do
  view=$(gh_read pr view "$PR_URL" --json mergeable,statusCheckRollup) || die "gh pr view failed for $PR_URL"
  mergeable=$(jq -er '.mergeable' <<< "$view") || die 'could not parse gh pr view output'
  read_checks "$view"
  state=$(jq -r '.state' <<< "$CHECKS")
  elapsed=$(($(date +%s) - start))

  if [ "$mergeable" = 'CONFLICTING' ]; then outcome='conflicting'; break; fi

  if [ -n "$SINCE" ] && [ "$elapsed" -lt 180 ] \
    && ! jq -e --arg since "$SINCE" '(.last_started // "") >= $since' <<< "$CHECKS" > /dev/null; then
    sleep 15
    continue
  fi

  # A conflicting head has no checks either, so `none` means nothing until mergeability is known.
  if [ "$state" != 'pending' ] && { [ "$state" != 'none' ] || [ "$mergeable" = 'MERGEABLE' ]; }; then
    outcome="$state"
    break
  fi
  if [ "$elapsed" -ge 1800 ]; then outcome='timeout'; break; fi
  sleep 30
done

jq -c --arg outcome "$outcome" --arg mergeable "$mergeable" \
  '{outcome: $outcome, mergeable: $mergeable, failed, cancelled, pending}' <<< "$CHECKS"
