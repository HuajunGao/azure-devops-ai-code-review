# AI Code Review - Local Test Harness

This directory contains tools for local testing of the AI code review pipeline.

## Test Files

- `local.test.ts` - Main test harness that mocks Azure DevOps and OpenAI APIs
- `mock-task-lib.ts` - Mock Azure DevOps task library functions
- `fixtures/` - JSON fixtures for mocking Azure DevOps API responses

## Fixtures Overview

All fixtures contain **real API output** from Azure DevOps for realistic testing:

### Core API Fixtures
- `pr-details.json` - Real PR #1442 details from Azure DevOps API  
- `iterations.json` - Real PR iterations (2 iterations)
- `threads.json` - Real discussion threads (6 threads total)
- `iteration-1-changes.json` - Real file changes for iteration 1 (3 files)
- `iteration-2-changes.json` - Real file changes for iteration 2 (3 files)

### Thread Comments (Real AI Comments)
- `comments-thread-6357.json` - AI comment about missing KPI mappings
- `comments-thread-6358.json` - AI comment + developer response about table name correction
- `comments-thread-6359.json` - AI comment about null filter definition
- `comments-thread-6360.json` - General AI review summary with cost metrics
- `comments-thread-6361.json` - System comment about branch update
- `comments-thread-6362.json` - Final AI review summary with updated cost metrics

### Test Data Structure
- **PR #1442**: Demo PR with typo corrections in config files
- **6 threads**: Mix of specific line comments and general reviews
- **Real AI feedback**: Actual OpenAI-generated comments from production use
- **Cost tracking**: Real usage metrics ($0.008-$0.009 per review)

## Environment Setup

The test harness uses real Azure DevOps identifiers for accurate simulation:

```bash
SYSTEM_TEAMFOUNDATIONCOLLECTIONURI="https://dev.azure.com/scalenegroup/"
SYSTEM_TEAMPROJECTID="da72e5de-9de9-480e-8381-2dd6b155b6f3"  
BUILD_REPOSITORY_ID="cadfd3f3-dd77-4bd9-aa4b-b2306c95f7dd"
SYSTEM_PULLREQUEST_PULLREQUESTID="1442"
SYSTEM_PULLREQUEST_SOURCECOMMITID="c99f0f862cb8dcfae0e4c09eb56a9031e1eb93b8"
SYSTEM_PULLREQUEST_TARGETCOMMITID="6a123de1c46b57e9a434226f3e0b6faca04bb66e"  
AZURE_DEVOPS_EXT_PAT="mock_token"
OPENAI_API_KEY="mock_openai_key"
INPUT_PROMPT="Code review this PR"
```

## Running Tests

```bash
cd ai-code-review
npm test
```

## Real Local Scenario Runner (No Azure DevOps Required)

Use this to test real model behavior locally with your own files:

- First pass: review `base -> issue` and print line comments
- Follow-up pass: review `issue -> fix` and print which issues were resolved/unresolved

### Files

- `test/real-scenario.mjs` - standalone runner for local scenario testing
- `test/scenarios/demo/` - sample scenario (`base.ts`, `issue.ts`, `fix.ts`)

### Required Environment Variables

- `AZURE_OPENAI_ENDPOINT`
- `AZURE_OPENAI_KEY`
- Optional: `AZURE_OPENAI_API_VERSION`
- Optional: `AZURE_OPENAI_DEPLOYMENT` (or pass `--model`)

### Quick Start

```bash
cd ai-code-review
npm run scenario:demo
```

### Custom Scenario

```bash
cd ai-code-review
npm run scenario -- \
  --base /path/to/base.ts \
  --issue /path/to/issue.ts \
  --fix /path/to/fix.ts \
  --file src/example.ts \
  --model gpt-5-mini \
  --reasoning-effort medium
```

Notes:
- `--reasoning-effort` supports `low|medium|high`; omit it for model default.
- The runner prints raw JSON so you can compare model behavior across versions.

The test validates:
- ✅ **6 total threads** found from real API data
- ✅ **Previous AI summary** captured from general threads  
- ✅ **File-specific AI threads** collected for 1 file
- ✅ **Realistic thread filtering** based on actual Azure DevOps structure

## Updating Fixtures

To refresh fixtures with new real API data:

```bash
# Fetch latest real API responses (requires Azure DevOps PAT)
cd ai-code-review/scripts
./fetch-ado-fixtures.sh

# Copy real API output to test fixtures
cp ../comparison/pr-details.json ../test/fixtures/
cp ../comparison/iterations.json ../test/fixtures/
cp ../comparison/threads.json ../test/fixtures/
cp ../comparison/iteration-*-changes.json ../test/fixtures/

# Fetch real thread comments
for thread_id in 6357 6358 6359 6360 6361 6362; do
    curl -u ":$AZURE_DEVOPS_EXT_PAT" \
        "https://dev.azure.com/scalenegroup/_apis/git/repositories/cadfd3f3-dd77-4bd9-aa4b-b2306c95f7dd/pullRequests/1442/threads/$thread_id/comments?api-version=7.1-preview.1" \
        > ../test/fixtures/comments-thread-$thread_id.json
done

# Validate test harness still works
npm test
```

## Test Architecture

The test harness:
1. **Mocks node-fetch** to intercept Azure DevOps API calls
2. **Returns real fixtures** for each API endpoint  
3. **Mocks OpenAI** to avoid API costs during testing
4. **Validates pipeline logic** with realistic data structure
5. **Tracks thread filtering** to ensure correct AI comment processing

This approach ensures local tests match production behavior while using real Azure DevOps API response structures.

## Legacy Notes

Previous versions of this test harness included:
- Real Azure OpenAI integration (`USE_REAL_OPENAI` environment variable)
- Environment variable mapping from `~/.zshrc`
- Shell script wrappers (`run-functional.sh`)

The current version focuses on **Azure DevOps API mocking** with **real fixtures** for more reliable and faster local testing.
