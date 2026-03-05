# AI Review Improvements — Implementation Plan

This document contains an actionable, prioritized plan to improve the AI code review workflow (based on `main.ts` and `chatCompletion.ts`). Follow the checklist and step-by-step items to implement improvements incrementally.

---

## Checklist

- [x] Add deterministic comment metadata to all bot comments.
- [ ] Create or reuse a single bot-controlled summary thread.
- [x] Require strict JSON schemas from the LLM outputs and add parse/error handling.
- [ ] Provide prior and current hunk context to follow-up prompts.
- [ ] Implement fuzzy mapping for moved/renamed code.
- [ ] Add token-budgeting, chunking & hierarchical summarization.
- [ ] Improve priority extraction and fallback heuristics.
- [ ] Preserve human comments when `overwriteComments` is used.
- [x] Add idempotency & deduplication when posting comments.
- [ ] Add retries and exponential backoff for API calls.
- [ ] Add observability: token metrics & telemetry.

---

## 1 — Add deterministic comment metadata (high priority)

**Why**
- Avoid brittle heuristics (author displayName, free-text searches) to re-associate threads across iterations.
- Make follow-up logic deterministic and robust to renames/formatting changes.

**What to add**
- Append a hidden machine-readable metadata blob to every bot comment. Example:

```html
<!-- ai-review:{"bot":"ai-review-bot","version":"3.1.4","file":"src/foo.ts","range":[30,30],"commentId":"c7a1b2","iterationId":42,"model":"gpt-4o"} -->
```

**Implementation steps**
1. Centralize a helper that builds metadata JSON and returns the hidden comment string.
2. Ensure every call that posts comments (summary or line comments) appends this metadata to the comment body.
3. Normalize file paths (strip leading `/`, use repo-root-relative paths).
4. Compute a stable hash for `commentId` (e.g., SHA1 of `{file}:{start}:{end}:{normalizedCommentText}`) to detect duplicates.

**Files to update**
- `pullrequest.ts` (AddComment / thread creation)
- `chatCompletion.ts` (where comments are created before posting)
- `main.ts` (top-level summary comment)

**Tests / validation**
- Unit: assert metadata presence and parseability.
- Integration: post to a test PR (or mock) and re-read metadata.

**Effort**: low — **Risk**: low

### Status
- Implemented in `ai-code-review/pullrequest.ts` and `ai-code-review/main.ts`.
- Bot comments now append hidden metadata in the format:
  - `<!-- ai-review:{...} -->`
- Metadata includes normalized file path, line range, stable SHA1-based `commentId`, iteration id, model, extension version, and comment kind.

---

## 2 — Post the official AI-summary to a single bot-controlled thread (high priority)

**Why**
- Deterministic retrieval of prior summaries and easier follow-up context.

**What to do**
- Create (or reuse) a single designated thread for the repo-level summary, include `summaryId` metadata, and update it on subsequent runs instead of creating new threads.

**Implementation steps**
1. Add `GetOrCreateBotSummaryThread()` helper in `pullrequest.ts`.
2. Add `summaryId` metadata to the summary comment.
3. On subsequent runs, `UpdateComment(commentId, newBody)` if thread found; otherwise create.

**Files to update**
- `pullrequest.ts`
- `main.ts`

**Tests**
- First-run: thread created. Second-run: thread updated, no duplicate summary threads.

**Effort**: low — **Risk**: low

---

## 3 — Require strict JSON schemas from the LLM (high priority)

**Why**
- Avoid brittle regex parsing; ensure machine-parseable outputs for line comments, follow-up results, and file priorities.

**Suggested JSON schemas**

- Line-by-line comments schema

```json
{
  "comments": [
    {
      "fileName": "src/foo.ts",
      "startLine": 10,
      "endLine": 10,
      "comment": "Description of the critical issue",
      "severity": "CRITICAL"
    }
  ]
}
```

- Follow-up review result schema

```json
{
  "acknowledgements": [ { "threadId": 123, "message": "Ack message" } ],
  "resolvedThreadIds": [123],
  "unresolvedThreadIds": [124],
  "newComments": [
    { "fileName":"src/foo.ts","startLine":10,"endLine":12,"comment":"New issue" }
  ]
}
```

- Summary file-priority schema

```json
{
  "filePriorities": [
    { "fileName": "src/foo.ts", "priority": "HIGH", "notes": "High risk change" }
  ],
  "overallSummary": "..."
}
```

**Implementation steps**
1. Update system prompts in `chatCompletion.ts` to explicitly require the LLM to return only valid JSON matching the schema.
2. Add instruction: if the model cannot comply, return `{"error":"PARSE_ERROR","raw":"<raw_text>"}`.
3. Update parsing logic to attempt `JSON.parse`, handle `PARSE_ERROR`, and safely fallback or log the raw text.
4. Keep a small regex fallback but do not rely on it for authoritative operations.

**Files to update**
- `chatCompletion.ts`
- `main.ts` (to handle parse-error paths)

**Tests**
- Unit: valid JSON parsing, PARSE_ERROR handling, and safe behavior when non-JSON returned.

**Effort**: medium — **Risk**: medium (prompt tuning needed)

### Status
- Implemented in `ai-code-review/chatCompletion.ts`.
- Line-by-line and follow-up prompts now explicitly require JSON-only responses.
- Added `PARSE_ERROR` handling path to avoid brittle behavior when model output is malformed.
- Added JSON parsing helper that can parse direct JSON or fenced `json` blocks.
- File priority extraction now attempts JSON-first parsing and falls back to markdown table parsing.

---

## 4 — Provide prior and current hunk context to follow-up prompts (high priority)

**Why**
- Improve the model's ability to determine if a prior thread is resolved, moved, or still present when line numbers shift.

**What to provide**
- For each prior thread evaluated, send:
  - `priorSnippet` (original commented lines)
  - `priorComment` (the original AI comment text)
  - `newSnippet` (updated nearby lines from current diff)

**Implementation steps**
1. Enrich `previousThreads` objects with the prior code snippet (pull from repo at that iteration or store snippet in metadata during first run).
2. Compose follow-up prompt to include an array of `{threadId, priorSnippet, priorComment, newSnippet}`.
3. Limit context to ±N lines to avoid token overrun.

**Files to update**
- `main.ts` (assemble previousThreads)
- `chatCompletion.ts` (follow-up prompt composition)

**Tests**
- Unit: mapping of prior snippet to thread metadata.
- Integration: follow-up prompt receives both snippets and returns JSON.

**Effort**: medium — **Risk**: medium

---

## 5 — Implement fuzzy mapping for moved/renamed code (medium priority)

**Why**
- Threads referencing hunks that were moved or files renamed need mapping instead of being orphaned.

**Approach**
- Option A: text-similarity based mapping between `priorSnippet` and new file contents.
- Option B: use a diff/patch algorithm (git) to find matching hunks.

**Implementation steps**
1. Add helper `findBestMatch(newFileContent, priorSnippet)` returning best line range and score.
2. Use helper during follow-up to map prior thread to new location if exact path not found.
3. If found, include `moved` status; otherwise archive/mark deleted.

**Files to update**
- `repository.ts` (file content access)
- `main.ts`
- `chatCompletion.ts`

**Tests**
- Unit tests against moved/slightly edited/no-match cases.

**Effort**: medium-high — **Risk**: medium

---

## 6 — Token-budgeting, chunking & hierarchical summarization (medium priority)

**Why**
- Prevent token limit errors and control cost on large diffs.

**What to do**
- Chunk large diffs by file or logical hunk. Summarize each chunk, then summarize the summaries.

**Implementation steps**
1. Implement `chunkDiff(diffText, maxTokens)`.
2. Update `GenerateSummary` and `GenerateIncrementalSummary` to summarize per-chunk and then aggregate.
3. Track token usage per chunk; enforce per-file token caps.

**Files to update**
- `chatCompletion.ts`
- `main.ts`

**Tests**
- Large diff simulation ensuring chunking prevents token errors and final aggregate is coherent.

**Effort**: medium — **Risk**: low-medium

---

## 7 — Improve priority extraction and fallback heuristics (medium priority)

**Why**
- `extractFilePriorities` should be reliable even when the AI fails to produce a perfect table.

**What to do**
- Make AI return `filePriorities` as JSON (see schema in item 3).
- Add fallback heuristics if JSON missing: file churn (add+rem lines), path heuristics (e.g., `src/` higher than `docs/`), and configurable critical directories.

**Files to update**
- `chatCompletion.ts`
- `main.ts`

**Tests**
- Unit tests for `extractFilePriorities` and heuristics.

**Effort**: medium — **Risk**: low

---

## 8 — Preserve human comments; safer overwrite behavior (medium priority)

**Why**
- `overwriteComments` may delete human reviewer comments; we should only delete bot-managed comments.

**What to do**
- Delete only comments that have bot metadata (see item 1). Add a task input `onlyDeleteBotComments` (default true) if needed.

**Implementation steps**
1. Modify `DeleteComments()` in `pullrequest.ts` to delete only comments with recognized bot metadata.
2. Log count and IDs of deleted threads.

**Files to update**
- `pullrequest.ts`
- `main.ts`

**Tests**
- Safety test: human comment without metadata remains untouched.

**Effort**: low — **Risk**: low

---

## 9 — Idempotency & deduplication (medium priority)

**Why**
- Avoid duplicate comments when the pipeline re-runs or a retry happens.

**What to do**
- Before creating a comment, compute the `commentHash` (same as `commentId`) and check for an existing comment with that metadata.
- If found, skip creating a duplicate; optionally update it.

**Implementation steps**
1. Add `findCommentByCommentId(commentId)` to `pullrequest.ts`.
2. Change posting flow: find existing -> update or skip.

**Files to update**
- `pullrequest.ts`
- `main.ts`

**Tests**
- Re-run: no duplicate comments created.

**Effort**: low-medium — **Risk**: low

### Status
- Implemented in `ai-code-review/pullrequest.ts`.
- Added metadata-based duplicate detection (`commentId`) before posting comments/replies.
- Re-runs now skip creating duplicate bot comments for the same issue hash.

---

## 10 — Retry & exponential backoff for API calls (low priority)

**Why**
- Improve resilience to transient OpenAI or Git API errors.

**What to do**
- Wrap OpenAI calls in a retry helper with exponential backoff (e.g., 3 retries). On repeated failure, add a repo-level comment describing the failure.

**Files to update**
- `chatCompletion.ts`
- `main.ts`

**Tests**
- Mock transient failures to ensure retries occur.

**Effort**: low — **Risk**: low

---

## 11 — Observability: token metrics & telemetry (low priority)

**Why**
- Track cost and performance for long-term monitoring and optimization.

**What to do**
- Log and optionally export metrics: tokens per summary, per-file tokens, total cost per PR, model type, time per file.
- Persist a JSON artifact in workspace or pipeline logs.

**Files to update**
- `main.ts`
- `chatCompletion.ts`

**Effort**: low — **Risk**: low

---

## Unit tests & QA checklist

- `matchesWildcardPattern` tests (complex patterns)
- `extractFilePriorities` tests (valid, malformed, missing)
- `consolidateLineComments` tests (duplicates and overlaps)
- `findBestMatch` tests for moved code
- Integration tests (mocked OpenAI) for FIRST and FOLLOW-UP runs, large diffs chunking

Suggested test framework: Jest (TypeScript)

---

## Example prompt snippets

**Line review system prompt (enforce JSON)**

Add to `lineReviewSystemPrompt`:

```
Return only valid JSON matching this schema: {"comments":[{"startLine":int,"endLine":int,"comment":string}]}. If you cannot comply, return {"error":"PARSE_ERROR","raw":"<raw text>"}.
```

**Follow-up system prompt (enforce JSON and include prior/new snippets)**

Add to `PerformFollowUpReview` prompt:

```
Input: an array of objects {threadId, priorSnippet, priorComment, newSnippet}. Output: JSON object {acknowledgements:[], resolvedThreadIds:[], unresolvedThreadIds:[], newComments:[]}. See example...
```

---

## Quick rollout plan (4-step minimal)

1. Implement metadata markers + bot summary thread (items 1 & 2). Validate on a test PR.
2. Enforce JSON outputs and update parsing logic (item 3). Run unit tests.
3. Add prior/new snippets to follow-up prompt (item 4). Test follow-up resolution.
4. Implement chunking & fuzzy mapping (items 5 & 6). Enable token budgeting.

---

## Short-term tasks (first sprint)

- TASK-001: Add `ai-review` metadata helper and include metadata in all bot comments (1–2 dev days).
- TASK-002: Create single bot summary thread and update vs create logic (1 day).
- TASK-003: Enforce JSON output for line comments and follow-up; update parsing and tests (2–3 days).
- TASK-004: Provide prior/new snippets for follow-up review (2–4 days).
- TASK-005: Add safe-delete logic to avoid removing human comments (1 day).

---

## Acceptance criteria (per item)

- Metadata is present and parseable for all bot comments.
- Follow-up run re-associates prior threads using metadata.
- AI outputs parse as valid JSON; parse failures are logged and handled.
- Human comments are never deleted by `overwriteComments` unless explicitly tagged for bot deletion.
- Chunking prevents token-limit failures for large PRs.

---

## Next steps

Pick one short-term task (TASK-001 recommended). I can implement that for you: code edits, tests, and a small smoke test.

---
