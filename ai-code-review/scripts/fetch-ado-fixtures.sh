#!/usr/bin/env bash
set -euo pipefail

# fetch-ado-fixtures.sh
# Fetch Azure DevOps PR-related endpoints and write JSON fixtures that the local test harness can use.
# Usage:
#   export AZURE_DEVOPS_PAT=... \
#          COLLECTION_URI="https://dev.azure.com/your-org/" \
#          PROJECT_ID="your-project-id" \
#          REPO_NAME="your-repo-name" \
#          PR_ID=123 \
#          API_VERSION="6.0" \
#   ./scripts/fetch-ado-fixtures.sh
#
# The script writes files under test/fixtures: pr-details.json, iterations.json, iteration-<id>-changes.json, threads.json, comments-thread-<id>.json

# Environment variables / defaults
COLLECTION_URI="https://dev.azure.com/scalenegroup/"
PROJECT_ID="da72e5de-9de9-480e-8381-2dd6b155b6f3"
REPO_NAME="azure-devops-ai-code-review-pipeline"
REPO_ID="cadfd3f3-dd77-4bd9-aa4b-b2306c95f7dd"
PR_ID="1442"
API_VERSION="${API_VERSION:-6.0}"

if [[ -z "$COLLECTION_URI" || -z "$PROJECT_ID" || -z "$REPO_NAME" || -z "$PR_ID" ]]; then
  echo "ERROR: You must set COLLECTION_URI, PROJECT_ID, REPO_NAME, PR_ID (or the matching env shortcuts)."
  echo "Example: COLLECTION_URI='https://dev.azure.com/myorg/' PROJECT_ID='myproj' REPO_NAME='myrepo' REPO_ID='repo-guid' PR_ID=123 AZURE_DEVOPS_PAT=...'"
  exit 2
fi

FIXTURE_DIR="$(dirname "$0")/../test/fixtures"
COMPARISON_DIR="$(dirname "$0")/../test/fixtures/api-comparison"
mkdir -p "$FIXTURE_DIR"
mkdir -p "$COMPARISON_DIR"


CURL_AUTH=( -H "Authorization: Bearer ${AZURE_DEVOPS_PAT}" -H "Content-Type: application/json" )

# Helper: run curl and save to file. If the response is HTML (starts with '<'),
# move it to a .http file for easier debugging so real JSON fixtures aren't overwritten.
fetch() {
  local url="$1"; shift
  local out="$1"; shift
  echo "Fetching: $url -> $out"
  curl -sS "${CURL_AUTH[@]}" "$url" -o "$out" || true

  if [[ -s "$out" ]]; then
    local firstChar
    firstChar=$(head -c 1 "$out" || echo '')
    if [[ "$firstChar" == "<" ]]; then
      local alt="${out%.json}.http"
      mv "$out" "$alt" || true
      echo "WARNING: response for $url appears to be HTML (saved to $alt)"
    fi
  fi
}

base_api="${COLLECTION_URI%/}/${PROJECT_ID}/_apis/git/repositories/${REPO_NAME}"

# Use REPO_ID if available, otherwise fall back to REPO_NAME
if [[ -n "${REPO_ID:-}" ]]; then
  base_api="${COLLECTION_URI%/}/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}"
fi

# 1) PR details
pr_url="$base_api/pullRequests/${PR_ID}?api-version=${API_VERSION}"
fetch "$pr_url" "$COMPARISON_DIR/pr-details.json"

# 2) Iterations
iter_url="$base_api/pullRequests/${PR_ID}/iterations?api-version=${API_VERSION}&includeCommits=true"
fetch "$iter_url" "$COMPARISON_DIR/iterations.json"

# 3) For each iteration, fetch changes
python3 - <<PY
import json,sys,os
fd=os.path.join(os.getcwd(),'test','fixtures','api-comparison')
path=os.path.join(fd,'iterations.json')
if not os.path.exists(path):
  sys.exit(0)
with open(path) as f:
  data=json.load(f)
vals=data.get('value') or []
for it in vals:
  iid=str(it.get('id'))
  print(iid)
PY > "$COMPARISON_DIR/.iteration_ids"

if [[ -s "$COMPARISON_DIR/.iteration_ids" ]]; then
  while IFS= read -r iteration_id || [[ -n "$iteration_id" ]]; do
    [[ -z "$iteration_id" ]] && continue
    changes_url="$base_api/pullRequests/${PR_ID}/iterations/${iteration_id}/changes?api-version=${API_VERSION}"
    fetch "$changes_url" "$COMPARISON_DIR/iteration-${iteration_id}-changes.json"
  done < "$COMPARISON_DIR/.iteration_ids"
else
  echo "No iterations found or iterations.json empty; skipping iteration changes fetch"
fi
rm -f "$COMPARISON_DIR/.iteration_ids"

# 4) Threads
threads_url="$base_api/pullRequests/${PR_ID}/threads?api-version=${API_VERSION}"
fetch "$threads_url" "$COMPARISON_DIR/threads.json"

# 5) For each thread, fetch comments
python3 - <<PY
import json,os,sys
fd=os.path.join(os.getcwd(),'test','fixtures','api-comparison')
threads_path=os.path.join(fd,'threads.json')
if not os.path.exists(threads_path):
  sys.exit(0)
with open(threads_path) as f:
  data=json.load(f)
vals=data.get('value') or []
for t in vals:
  tid=t.get('id')
  if not tid:
    continue
  print(tid)
PY > "$COMPARISON_DIR/.thread_ids"

if [[ -s "$COMPARISON_DIR/.thread_ids" ]]; then
  while IFS= read -r thread_id || [[ -n "$thread_id" ]]; do
    [[ -z "$thread_id" ]] && continue
    comments_url="$base_api/pullRequests/${PR_ID}/threads/${thread_id}/comments?api-version=${API_VERSION}"
    fetch "$comments_url" "$COMPARISON_DIR/comments-thread-${thread_id}.json"
  done < "$COMPARISON_DIR/.thread_ids"
else
  echo "No threads found or threads.json empty; skipping thread comments fetch"
fi
rm -f "$COMPARISON_DIR/.thread_ids"

# 6) For each iteration, fetch diffs
if [[ -s "$COMPARISON_DIR/iterations.json" ]]; then
  echo "Fetching diffs for each iteration..."
  python3 - <<PY
import json,sys,os
fd=os.path.join(os.getcwd(),'test','fixtures','api-comparison')
path=os.path.join(fd,'iterations.json')
if not os.path.exists(path):
  sys.exit(0)
with open(path) as f:
  data=json.load(f)
vals=data.get('value') or []
for it in vals:
  iid=str(it.get('id'))
  print(iid)
PY > "$COMPARISON_DIR/.iteration_ids_for_diffs"

  while IFS= read -r iteration_id || [[ -n "$iteration_id" ]]; do
    [[ -z "$iteration_id" ]] && continue
    # Diff for specific iteration
    diff_url="$base_api/pullRequests/${PR_ID}/iterations/${iteration_id}?api-version=${API_VERSION}&\$format=json"
    fetch "$diff_url" "$COMPARISON_DIR/iteration-${iteration_id}-diff.json"
  done < "$COMPARISON_DIR/.iteration_ids_for_diffs"
  rm -f "$COMPARISON_DIR/.iteration_ids_for_diffs"
else
  echo "No iterations found; skipping diff fetch"
fi

# 7) Print summary
echo "API comparison files written to: $COMPARISON_DIR"
ls -la "$COMPARISON_DIR"

echo "Done. Compare the real API output with existing fixtures to identify differences."
