# Test Fixtures

This directory contains JSON fixtures for Azure DevOps API responses used in local testing.

## Files Description

### Mock API Response Fixtures

- **`pr-details.json`** - Pull request details response from `/pullRequests/{id}`
- **`iterations.json`** - PR iterations list response from `/pullRequests/{id}/iterations`
- **`iteration-1-changes.json`** - Changes for iteration 1 from `/pullRequests/{id}/iterations/1/changes`
- **`iteration-2-changes.json`** - Changes for iteration 2 from `/pullRequests/{id}/iterations/2/changes`
- **`threads.json`** - PR discussion threads from `/pullRequests/{id}/threads`
- **`comments-thread-{id}.json`** - Comments for specific threads from `/pullRequests/{id}/threads/{threadId}/comments`

## Usage

### Using Mock Fixtures (Default)

The test harness in `local.test.ts` automatically uses these fixtures when `USE_REAL_ADO_API` is not set to `1`:

```bash
npm test  # Uses mock fixtures
```

### Using Real Azure DevOps API

To use real Azure DevOps API for testing:

```bash
export USE_REAL_ADO_API=1
export AZURE_DEVOPS_PAT=your_pat_token
npm test
```

### Fetching Fresh Fixtures

To update fixtures with real data from Azure DevOps:

```bash
# Set required environment variables
export AZURE_DEVOPS_PAT=your_pat_token

# Use the convenience script with defaults from local.test.ts
./scripts/run-fetch-fixtures.sh

# Or set custom values
export COLLECTION_URI="https://dev.azure.com/your-org/"
export PROJECT_ID="your-project-id"
export REPO_NAME="your-repo-name"
export PR_ID=123
./scripts/run-fetch-fixtures.sh
```

## Fixture Structure

### Pull Request Details (`pr-details.json`)
Contains basic PR information including ID, title, description, source/target branches, reviewers, and commit information.

### Iterations (`iterations.json`)
Lists all iterations (updates) to the PR with commit information and change counts.

### Iteration Changes (`iteration-{id}-changes.json`)
Detailed file changes for each iteration including change types (add, edit, delete) and change tracking IDs.

### Threads (`threads.json`)
Discussion threads on the PR, including both general comments and line-specific comments with thread context.

### Comments (`comments-thread-{id}.json`)
Individual comments within each thread, including author information and parent comment relationships.

## Customization

To add support for additional endpoints:

1. Update the mock in `local.test.ts` to handle new URL patterns
2. Create corresponding fixture files
3. Update the fetch scripts to retrieve the new data
4. Document the new fixtures in this README

## Notes

- Fixtures contain realistic but fake data for testing purposes
- All sensitive information (IDs, tokens, etc.) are mock values
- The structure matches Azure DevOps REST API v6.0 responses
- Change tracking IDs are used for line-level commenting functionality
