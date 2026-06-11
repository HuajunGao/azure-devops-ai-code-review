# AI Code Review DevOps Extension (Enhanced Fork)

Azure DevOps extension for automated pull request reviews using your own Azure OpenAI deployment.

This repository is a fork of [`tlaukkanen/azure-devops-ai-code-review`](https://github.com/tlaukkanen/azure-devops-ai-code-review), with upstream baseline at commit `fb71a329a07755813f09a992052790fa123c06b6`.

## What this fork adds

- Follow-up review flow across PR iterations (acknowledge fixed issues, keep unresolved ones visible)
- Priority-based line-by-line review to focus token usage on critical files first
- Idempotent/deduplicated PR comments to avoid repeated bot noise
- Deterministic hidden metadata on AI comments for robust tracking
- JSON-structured model outputs with parse-error fallback handling
- Configurable model behavior (`temperature`, `top_p`, `reasoning effort`)
- Improved local test harness with realistic Azure DevOps fixtures
- Automated multi-file version synchronization and pipeline version bumping
- Better runtime error handling and publish pipeline improvements

## Core features

- Uses your own Azure OpenAI endpoint and key (no code leaves your tenant beyond your configured model endpoint)
- PR summary comments and detailed line-level review comments
- File/folder include-exclude controls
- Cost estimation from configurable token prices
- Optional whole-diff review mode
- Optional follow-up review mode for subsequent PR iterations

## Prerequisites

- Azure DevOps project and pipeline
- Azure OpenAI deployment endpoint URL
- Azure OpenAI API key
- Optional token pricing values (for cost reporting)

## Quick start

Install the extension in Azure DevOps, then add the task to your PR validation pipeline:

```yaml
trigger:
  branches:
    exclude:
      - "*"

pr:
  branches:
    include:
      - "*"

jobs:
- job: CodeReview
  pool:
    vmImage: ubuntu-latest
  steps:
  - task: AICodeReview@1
    inputs:
      azureOpenAiDeploymentEndpointUrl: $(AzureOpenAiDeploymentEndpoint)
      azureOpenAiApiKey: $(AzureOpenAiDeploymentKey)
      azureOpenAiApiVersion: "2024-07-01-preview"

      reviewBugs: true
      reviewPerformance: true
      reviewBestPractices: true
      enableLineByLineReview: true
      enableFollowUpReview: true

      lowestPriorityToReview: "HIGH"
      reviewWholeDiffAtOnce: false

      maxTokens: 16384
      modelTemperature: "1.0"
      modelTop_p: "1.0"
      modelReasoningEffort: "NONE"

      promptTokensPricePerMillionTokens: "0.15"
      completionTokensPricePerMillionTokens: "0.60"
      addCostToComments: true

      fileExtensions: ".js,.ts,.py,.tf,.yml,.yaml"
      fileExcludes: ""
      folderExcludes: "node_modules,dist,docs"
      repoInstructionFiles: "AGENTS.md,.ai-review.md"
      includeRepoContext: true
      repoContextMaxTokens: "6000"
      fileContextLines: "80"
      additionalPrompts: |
        Only flag genuine bugs, security vulnerabilities, or clear performance issues.
```

Enable pipeline setting **Allow scripts to access OAuth token**.

To use the OCR-backed review path, install the [`ocr` CLI](https://github.com/alibaba/open-code-review) (`npm install -g @alibaba-group/open-code-review`) on the agent and switch the task input:

```yaml
      reviewEngine: ocr
      ocrCommand: ocr
```

In OCR mode, the extension still posts Azure DevOps inline comments; OCR only replaces the review engine that produces the summary and line findings. The Azure OpenAI task inputs are not required in this mode. Two extra agent requirements apply:

- OCR brings its own LLM configuration. Set `OCR_LLM_URL`, `OCR_LLM_TOKEN`, and `OCR_LLM_MODEL` (plus `OCR_USE_ANTHROPIC=true` for Anthropic-style APIs) as pipeline variables/secrets, or configure via `ocr config set`. For Azure OpenAI deployments, point `OCR_LLM_URL` at the OpenAI-compatible base, e.g. `https://<resource>.openai.azure.com/openai/v1`.
- OCR diffs `origin/<target branch>` against `HEAD`, so the target branch ref must exist in the checkout. Use `fetchDepth: 0` in the checkout step or run `git fetch origin <target branch>` before the task.

For repository-specific review guidance, add an `AGENTS.md` file to the target repository. The task reads matching instruction files from the repo root and changed-file parent folders, then sends those rules with lightweight project metadata and nearby source context.

## Local development and tests

```bash
cd ai-code-review
npm test
```

For deterministic local scenario runs:

```bash
cd ai-code-review
npm run scenario:demo
```

## Versioning

Project version is synchronized across extension/task files from the root `package.json`.

- `npm run bump:patch`
- `npm run bump:minor`
- `npm run bump:major`
- `npm run update-version`

See [`VERSIONING.md`](VERSIONING.md).

## Security note

Before publishing, validate that repository metadata, fixtures, and scripts do not include internal organization names, emails, or private URLs.

## License

MIT License. See [LICENSE.txt](LICENSE.txt).

## Attribution

Originally based on:

- [`a1dancole/OpenAI-Code-Review`](https://github.com/a1dancole/OpenAI-Code-Review)
- [`tlaukkanen/azure-devops-ai-code-review`](https://github.com/tlaukkanen/azure-devops-ai-code-review)
