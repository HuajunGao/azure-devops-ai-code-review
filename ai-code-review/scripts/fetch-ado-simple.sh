#!/usr/bin/env bash
set -euo pipefail

# Simple script to fetch real API output without complex Python processing
COLLECTION_URI="https://dev.azure.com/scalenegroup/"
PROJECT_ID="da72e5de-9de9-480e-8381-2dd6b155b6f3"
REPO_NAME="azure-devops-ai-code-review-pipeline"
REPO_ID="cadfd3f3-dd77-4bd9-aa4b-b2306c95f7dd"
PR_ID="1442"
API_VERSION="6.0"

COMPARISON_DIR="$(dirname "$0")/../test/fixtures/api-comparison"
mkdir -p "$COMPARISON_DIR"

CURL_AUTH=( -H "Authorization: Bearer ${AZURE_DEVOPS_PAT}" -H "Content-Type: application/json" )

# Helper function
fetch() {
  local url="$1"
  local out="$2"
  echo "Fetching: $url -> $out"
  curl -sS "${CURL_AUTH[@]}" "$url" -o "$out" || true
}

base_api="${COLLECTION_URI%/}/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}"

# Fetch basic data
echo "=== Fetching PR details ==="
pr_url="$base_api/pullRequests/${PR_ID}?api-version=${API_VERSION}"
fetch "$pr_url" "$COMPARISON_DIR/pr-details.json"

echo "=== Fetching iterations ==="
iter_url="$base_api/pullRequests/${PR_ID}/iterations?api-version=${API_VERSION}&includeCommits=true"
fetch "$iter_url" "$COMPARISON_DIR/iterations.json"

echo "=== Fetching threads ==="
threads_url="$base_api/pullRequests/${PR_ID}/threads?api-version=${API_VERSION}"
fetch "$threads_url" "$COMPARISON_DIR/threads.json"

# Fetch changes for known iterations (hardcoded for simplicity)
echo "=== Fetching changes for iterations ==="
for iter_id in 1 2; do
  changes_url="$base_api/pullRequests/${PR_ID}/iterations/${iter_id}/changes?api-version=${API_VERSION}"
  fetch "$changes_url" "$COMPARISON_DIR/iteration-${iter_id}-changes.json"
done

# Fetch comments for known thread IDs (will fetch what we can)
echo "=== Fetching comments for threads ==="
for thread_id in 1 2 3 4 5; do
  comments_url="$base_api/pullRequests/${PR_ID}/threads/${thread_id}/comments?api-version=${API_VERSION}"
  fetch "$comments_url" "$COMPARISON_DIR/comments-thread-${thread_id}.json"
done

echo "=== Fetching diffs ==="
# Try different diff endpoints
for iter_id in 1 2; do
  # Try the iteration endpoint with different formats
  diff_url1="$base_api/pullRequests/${PR_ID}/iterations/${iter_id}?api-version=${API_VERSION}"
  fetch "$diff_url1" "$COMPARISON_DIR/iteration-${iter_id}-details.json"
  
  # Try the changes endpoint which might have diff info
  diff_url2="$base_api/pullRequests/${PR_ID}/iterations/${iter_id}/changes?api-version=${API_VERSION}"
  fetch "$diff_url2" "$COMPARISON_DIR/iteration-${iter_id}-changes-detailed.json"
done

echo "=== Files created ==="
ls -la "$COMPARISON_DIR"

echo "Done! Check the api-comparison directory for real API responses."
