# Local Testing for AI Code Review

This directory contains the local testing setup for the Azure DevOps AI Code Review extension.

## Quick Start

Run the local test with your real Azure OpenAI endpoint:

```bash
npm test
```

## Test Configuration

The test uses your environment variables from `~/.zshrc`:
- `AZURE_DEVOPS_PAT` - Your Azure DevOps Personal Access Token  
- `AZURE_OPENAI_ENDPOINT` - Your Azure OpenAI deployment endpoint
- `AZURE_OPENAI_KEY` - Your Azure OpenAI API key
- `AZURE_OPENAI_API_VERSION` - API version (optional)

## Test Modes

**Real OpenAI (default):**
```bash
npm test
# Uses your real Azure OpenAI endpoint and API key
```

**Mocked OpenAI:**
```bash
USE_REAL_OPENAI=0 npm test
# Uses mocked OpenAI responses for faster testing
```

## Files

- `test/local.test.ts` - Main local test file
- `test/mock-task-lib.ts` - Monkey-patch for azure-pipelines-task-lib
- `run-functional.sh` - Shell script with additional options

## How It Works

The test uses a monkey-patch approach to override the Azure Pipelines Task Library functions:
- Maps your `AZURE_DEVOPS_PAT` to `System.AccessToken`
- Maps your OpenAI environment variables to task inputs
- Mocks Azure DevOps API calls for safe local testing
- Optionally uses real OpenAI API calls for end-to-end testing

## Expected Results

✅ **Success**: Test completes with "No code changes to review" (expected when no git changes)
❌ **OAuth Error**: Should NOT occur - indicates mock setup issue
⚠️ **Other Errors**: May occur due to missing git context, network issues, etc. (acceptable)

The primary goal is to verify that authentication and configuration work properly in your local environment.
