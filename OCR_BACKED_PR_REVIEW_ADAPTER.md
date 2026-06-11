# OCR-Backed PR Review Adapter

## Requirement

The goal was to keep Azure DevOps inline PR comments, but improve review quality by using OCR (`alibaba/open-code-review`) as the review engine instead of only prompting an LLM with the local diff.

The key constraints were:

- Keep Azure DevOps as the system that actually posts inline comments.
- Avoid feeding the full repository into the prompt.
- Make the solution work inside the existing Azure Pipelines job.
- Convert OCR output into the same comment shape the extension already understands.

## Plan

The plan was to treat OCR as a review generator and leave the current extension responsible for Azure DevOps posting.

Planned flow:

1. Run OCR on the checked-out PR repository in the pipeline.
2. Ask OCR for structured JSON output.
3. Normalize OCR output into:
   - one summary comment
   - zero or more inline review comments
   - optional file priorities
4. Reuse the existing Azure DevOps comment posting logic.
5. Keep the existing Azure OpenAI flow available behind a review-engine switch.

This avoided a rewrite of the extension and made the OCR path an additive feature.

## Implementation

The implementation added a new OCR review adapter and a review-engine switch.

### New OCR adapter

Added `ai-code-review/ocrReview.ts` to:

- execute `ocr review --from <base> --to <head> --format json --audience agent`
- optionally pass background context
- parse OCR stdout
- normalize multiple JSON shapes into the extension’s internal comment format
- safely fall back when OCR output is malformed or empty

### Main task routing

Updated `ai-code-review/main.ts` to:

- read a new `reviewEngine` input
- branch early into OCR mode when requested
- keep the existing Azure OpenAI path unchanged for the default mode
- post OCR results using the same Azure DevOps comment APIs already used by the extension

### Task configuration

Updated `ai-code-review/task.json` to add:

- `reviewEngine`
- `ocrCommand`

### Tests and harness

Added and updated tests so OCR mode is covered:

- JSON normalization tests for OCR output
- command invocation test for the OCR adapter
- end-to-end local test for OCR routing through `main.ts`
- test harness mocks for OCR mode

### Documentation

Updated `README.md` to explain:

- how to enable OCR mode
- that `ocr` must be installed on the build agent
- that Azure DevOps still owns the inline comment posting

## Result

The extension now supports two review engines:

- `azureOpenAI` for the existing prompt-based path
- `ocr` for OCR-backed review generation with Azure DevOps inline comments

The first OCR integration is focused on inline review comments and summary posting. OCR-driven follow-up resolution is not part of this initial implementation.

## Validation against the real OCR CLI

The adapter was validated by installing `@alibaba-group/open-code-review` and running `ocr review --from <base> --to HEAD --format json --audience agent` against a real diff with a live LLM. The actual output schema differed from the initial assumptions:

- Inline comments use snake_case fields: `path`, `content`, `start_line`, `end_line`, plus `suggestion_code`/`existing_code` with a concrete fix.
- The top-level `summary` field is a stats object (`files_reviewed`, `comments`, `total_tokens`, `elapsed`), not text.

The normalizer was updated accordingly: snake_case line keys are parsed, a readable summary is synthesized from the stats object, and `suggestion_code` is appended to each comment as a fenced code block. The captured real output is checked in at `ai-code-review/test/fixtures/ocr-real-output.json` and exercised by a regression test in `ai-code-review/test/ocr-review.test.ts`.

Follow-up fixes from review:

- Azure OpenAI inputs (`azureOpenAiDeploymentEndpointUrl`, `azureOpenAiApiKey`, `azureOpenAiApiVersion`) are no longer required when `reviewEngine` is `ocr`.
- `overwriteComments` is honored in OCR mode on first-iteration reviews.
- README documents OCR's own LLM configuration (`OCR_LLM_URL`/`OCR_LLM_TOKEN`/`OCR_LLM_MODEL`) and the requirement that the target branch ref is fetched (`fetchDepth: 0`).
