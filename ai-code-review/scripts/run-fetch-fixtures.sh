#!/usr/bin/env bash
set -euo pipefail

# run-fetch-fixtures.sh
# Convenience wrapper to run fetch-ado-fixtures.sh with sensible defaults
# Usage:
#   ./scripts/run-fetch-fixtures.sh [--basic]
# Environment vars used (defaults shown):
#   AZURE_DEVOPS_PAT (required)
#   COLLECTION_URI (default from local.test.ts)
#   PROJECT_ID (default from local.test.ts)
#   REPO_NAME (default from local.test.ts)
#   PR_ID (default from local.test.ts)
#   API_VERSION (default 6.0)

# Defaults copied from test/local.test.ts
COLLECTION_URI_DEFAULT='https://dev.azure.com/scalenegroup/'
PROJECT_ID_DEFAULT='da72e5de-9de9-480e-8381-2dd6b155b6f3'
REPO_NAME_DEFAULT='azure-devops-ai-code-review-pipeline'
PR_ID_DEFAULT=1442
API_VERSION_DEFAULT='6.0'

USE_BASIC_AUTH=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --basic)
      USE_BASIC_AUTH=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--basic]"
      exit 0
      ;;
    *)
      echo "Unknown arg: $1"
      exit 1
      ;;
  esac
done

: "${AZURE_DEVOPS_PAT:?AZURE_DEVOPS_PAT must be set}"
export USE_BASIC_AUTH
export COLLECTION_URI="${COLLECTION_URI:-$COLLECTION_URI_DEFAULT}"
export PROJECT_ID="${PROJECT_ID:-$PROJECT_ID_DEFAULT}"
export REPO_NAME="${REPO_NAME:-$REPO_NAME_DEFAULT}"
export PR_ID="${PR_ID:-$PR_ID_DEFAULT}"
export API_VERSION="${API_VERSION:-$API_VERSION_DEFAULT}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
FETCH_SCRIPT="$SCRIPT_DIR/fetch-ado-fixtures.sh"

chmod +x "$FETCH_SCRIPT"

echo "Running fetch script with the following settings:"
echo "  COLLECTION_URI=$COLLECTION_URI"
echo "  PROJECT_ID=$PROJECT_ID"
echo "  REPO_NAME=$REPO_NAME"
echo "  PR_ID=$PR_ID"
echo "  USE_BASIC_AUTH=$USE_BASIC_AUTH"

echo "Starting fetch..."
"$FETCH_SCRIPT"

echo "Done. Fixtures are in $(dirname "$SCRIPT_DIR")/test/fixtures"
