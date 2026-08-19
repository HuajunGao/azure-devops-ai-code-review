import tl = require('azure-pipelines-task-lib/task');
import { AzureOpenAI } from 'openai';
import { ChatCompletion } from './chatCompletion';
import { Repository } from './repository';
import { PullRequest } from './pullrequest';
import { OcrReviewAdapter, OcrReviewComment, buildOcrCommentBadge, formatOcrFindingsForSummary, ocrSeverityRank } from './ocrReview';
import { getBuildServiceName } from './utils/devops';
import "@azure/openai/types";

interface RunOcrReviewLegacySummaryOptions {
    chatCompletion: ChatCompletion;
    modelUsed: string;
    mode: 'first' | 'followup';
    previousSummaryContent: string | null;
    fullNumberedDiff: string;
    pullRequestTitle: string;
    pullRequestDescription: string;
    // Tokens already spent on follow-up review calls before runOcrReview was invoked,
    // so the posted cost breakdown reflects the whole hybrid run, not just this call.
    promptTokensSoFar: number;
    completionTokensSoFar: number;
}

interface RunOcrReviewOptions {
    baseRef: string;
    headRef: string;
    sourceRepoPath: string;
    filesToReview: string[];
    reviewContext: string;
    additionalPrompts: string;
    ocrCommand: string;
    modelUsed: string;
    extensionVersion: string;
    addCostToComments: boolean;
    maxCommentsPerFile: number;
    promptTokensPricePerMillionTokens: number;
    completionTokensPricePerMillionTokens: number;
    legacySummary?: RunOcrReviewLegacySummaryOptions;
    // FOLLOW-UP acceptance policy: once a file already has prior (unresolved-until-now) AI
    // feedback, a follow-up push that adequately addresses it shouldn't keep accumulating
    // low-stakes nitpicks — only findings at or above this severity are still posted for
    // those files. Undefined/mode==='first' means no floor is applied.
    mode: 'first' | 'followup';
    filesWithPriorFeedback?: Set<string>;
    followUpMinSeverityRank?: number;
    followUpMinSeverityLabel?: string;
}

export class Main {
    private static _chatCompletion: ChatCompletion;
    private static _repository: Repository;
    private static _pullRequest: PullRequest;
    private static readonly AI_REVIEW_METADATA_REGEX = /<!-- ai-review:(\{[\s\S]*?\}) -->/;

    private static extractAiReviewMetadata(content: string): { iterationId?: number; kind?: string; file?: string | null } | null {
        if (!content) {
            return null;
        }

        const match = Main.AI_REVIEW_METADATA_REGEX.exec(content);
        if (!match?.[1]) {
            return null;
        }

        try {
            return JSON.parse(match[1]) as { iterationId?: number; kind?: string; file?: string | null };
        } catch {
            return null;
        }
    }

    private static collectPriorAiThreadsByFile(threads: any[], buildServiceName: string, latestIterationId: number): Map<string, any[]> {
        const previousAiThreadsByFile = new Map<string, any[]>();

        for (const thread of threads) {
            const filePath = thread?.threadContext?.filePath as string | undefined;
            const comments = Array.isArray(thread?.comments) ? thread.comments : [];
            if (!filePath || comments.length === 0) {
                continue;
            }

            const hasAiMetadata = comments.some((comment: any) => {
                if (comment?.author?.displayName !== buildServiceName) {
                    return false;
                }

                const metadata = Main.extractAiReviewMetadata(typeof comment?.content === 'string' ? comment.content : '');
                return typeof metadata?.iterationId === 'number' && metadata.iterationId < latestIterationId;
            });
            if (!hasAiMetadata) {
                continue;
            }

            const normalized = filePath.startsWith('/') ? filePath.substring(1) : filePath;
            const list = previousAiThreadsByFile.get(normalized) ?? [];
            list.push(thread);
            previousAiThreadsByFile.set(normalized, list);
        }

        return previousAiThreadsByFile;
    }

    private static selectPreviousSummaryContent(threads: any[], buildServiceName: string, latestIterationId: number): string | null {
        let selectedSummary: { iterationId: number; content: string } | null = null;

        for (const thread of threads) {
            if (thread?.threadContext?.filePath) {
                continue;
            }

            const comments = Array.isArray(thread?.comments) ? thread.comments : [];
            for (const comment of comments) {
                if (comment?.author?.displayName !== buildServiceName || typeof comment?.content !== 'string') {
                    continue;
                }

                const metadata = Main.extractAiReviewMetadata(comment.content);
                if (!metadata || metadata.kind !== 'summary' || typeof metadata.iterationId !== 'number') {
                    continue;
                }

                if (metadata.iterationId >= latestIterationId) {
                    continue;
                }

                if (!selectedSummary || metadata.iterationId > selectedSummary.iterationId) {
                    selectedSummary = {
                        iterationId: metadata.iterationId,
                        content: comment.content
                    };
                }
            }
        }

        return selectedSummary?.content ?? null;
    }

    // Finds the most recently posted bot summary comment (across all iterations) so it
    // can be updated in place instead of accumulating a new summary comment every run.
    private static findLatestSummaryComment(threads: any[], buildServiceName: string): { threadId: number; commentId: number } | null {
        let best: { threadId: number; commentId: number; iterationId: number } | null = null;

        for (const thread of threads) {
            if (thread?.threadContext?.filePath) {
                continue;
            }

            const threadId = thread?.id;
            if (typeof threadId !== 'number') {
                continue;
            }

            const comments = Array.isArray(thread?.comments) ? thread.comments : [];
            for (const comment of comments) {
                if (comment?.author?.displayName !== buildServiceName || typeof comment?.content !== 'string' || typeof comment?.id !== 'number') {
                    continue;
                }

                const metadata = Main.extractAiReviewMetadata(comment.content);
                if (!metadata || metadata.kind !== 'summary' || typeof metadata.iterationId !== 'number') {
                    continue;
                }

                if (!best || metadata.iterationId > best.iterationId) {
                    best = { threadId, commentId: comment.id, iterationId: metadata.iterationId };
                }
            }
        }

        return best ? { threadId: best.threadId, commentId: best.commentId } : null;
    }

    // Collects the line ranges of currently-active bot line comments, per file, so newly
    // generated OCR comments that overlap them can be skipped instead of duplicating
    // feedback OCR already gave (OCR re-reviews the full diff each run and has no memory
    // of what it already flagged).
    private static collectActiveLineCommentRangesByFile(threads: any[], buildServiceName: string): Map<string, { startLine: number; endLine: number }[]> {
        const rangesByFile = new Map<string, { startLine: number; endLine: number }[]>();

        for (const thread of threads) {
            const filePath = thread?.threadContext?.filePath as string | undefined;
            if (!filePath || !Main.isThreadActive(thread)) {
                continue;
            }

            const comments = Array.isArray(thread?.comments) ? thread.comments : [];
            const hasBotComment = comments.some((comment: any) => comment?.author?.displayName === buildServiceName);
            if (!hasBotComment) {
                continue;
            }

            const startLine = thread?.threadContext?.rightFileStart?.line;
            const rawEndLine = thread?.threadContext?.rightFileEnd?.line;
            if (typeof startLine !== 'number' || typeof rawEndLine !== 'number') {
                continue;
            }
            // AddComment stores rightFileEnd as endLine + 1 (see AddComment's threadContext).
            const endLine = rawEndLine - 1;

            const normalized = filePath.startsWith('/') ? filePath.substring(1) : filePath;
            const list = rangesByFile.get(normalized) ?? [];
            list.push({ startLine: Math.min(startLine, endLine), endLine: Math.max(startLine, endLine) });
            rangesByFile.set(normalized, list);
        }

        return rangesByFile;
    }

    // Recomputed fresh from current thread state every run rather than accumulated, so it
    // can never double-count or drift out of sync with manual thread edits. A finding only
    // counts as "adopted" once our own follow-up review left its confirmation marker
    // (kind 'followup-reply') on the thread -- never merely because a human resolved/closed
    // it without us verifying an actual code fix.
    private static computeAdoptionStats(threads: any[], buildServiceName: string): { adopted: number; wontFix: number; pending: number; total: number } {
        let adopted = 0;
        let wontFix = 0;
        let pending = 0;

        for (const thread of threads) {
            if (!thread?.threadContext?.filePath) {
                continue;
            }

            const comments = Array.isArray(thread?.comments) ? thread.comments : [];
            const botComments = comments.filter((comment: any) => comment?.author?.displayName === buildServiceName && typeof comment?.content === 'string');
            if (botComments.length === 0) {
                continue;
            }

            const botMetadata: ({ kind?: string } | null)[] = botComments.map((comment: any) => Main.extractAiReviewMetadata(comment.content));
            const isFinding = botMetadata.some((metadata: { kind?: string } | null) => metadata?.kind === 'line' || metadata?.kind === 'followup-new');
            if (!isFinding) {
                continue;
            }

            const confirmedFixed = botMetadata.some((metadata: { kind?: string } | null) => metadata?.kind === 'followup-reply');
            const status = thread?.status;
            const isWontFix = status === 3 || (typeof status === 'string' && status.toLowerCase() === 'wontfix');

            if (confirmedFixed) {
                adopted++;
            } else if (isWontFix) {
                wontFix++;
            } else {
                pending++;
            }
        }

        return { adopted, wontFix, pending, total: adopted + wontFix + pending };
    }

    private static formatAdoptionStats(stats: { adopted: number; wontFix: number; pending: number; total: number }): string {
        if (stats.total === 0) {
            return '';
        }

        const adoptionRate = Math.round((stats.adopted / stats.total) * 100);
        return [
            '### 📊 Review adoption',
            `- ✅ Adopted (confirmed fixed by follow-up review): ${stats.adopted}`,
            `- 🚫 Won't fix: ${stats.wontFix}`,
            `- ⏳ Not yet adopted: ${stats.pending}`,
            `- Adoption rate: ${adoptionRate}% of ${stats.total} flagged issue${stats.total === 1 ? '' : 's'}`
        ].join('\n');
    }

    // Emits the same adoption tally two ways so downstream consumers can pick whichever fits:
    // a log line for quick debugging/grepping, and a pipeline output variable so a later step
    // in the *same job* (e.g. a Confluence/Wiki push step) can read it without log-scraping.
    private static emitAdoptionMetrics(stats: { adopted: number; wontFix: number; pending: number; total: number }): void {
        if (stats.total === 0) {
            return;
        }

        const payload = JSON.stringify(stats);
        console.info(`AI-REVIEW-ADOPTION-METRICS: ${payload}`);
        tl.setVariable('aiReviewAdoptionMetrics', payload, false, true);
    }

    private static overlapsExistingRange(startLine: number, endLine: number, ranges: { startLine: number; endLine: number }[], padding: number = 1): boolean {
        for (const range of ranges) {
            const paddedStart = range.startLine - padding;
            const paddedEnd = range.endLine + padding;
            if (startLine <= paddedEnd && paddedStart <= endLine) {
                return true;
            }
        }
        return false;
    }

    private static isThreadActive(thread: any): boolean {
        const status = thread?.status;
        if (typeof status === 'number') {
            return status === 1;
        }
        if (typeof status === 'string') {
            return status.toLowerCase() === 'active';
        }
        return true;
    }

    private static async postFollowUpComment(
        fileToReview: string,
        eligibleThreads: any[],
        newComment: { fileName: string; startLine: number; endLine: number; comment: string; threadId?: number },
        modelUsed: string,
        extensionVersion: string
    ): Promise<void> {
        if (typeof newComment.threadId === 'number') {
            const thread = eligibleThreads.find((candidate: any) => candidate.id === newComment.threadId);
            const parentId = Array.isArray(thread?.comments) && thread.comments.length > 0
                ? thread.comments[thread.comments.length - 1].id
                : undefined;
            console.info(`FOLLOW-UP: Replying on existing thread ${newComment.threadId} for ${fileToReview} lines ${newComment.startLine}-${newComment.endLine}`);
            await this._pullRequest.ReplyToThread(newComment.threadId, newComment.comment, parentId, {
                model: modelUsed,
                extensionVersion,
                kind: 'followup-reply'
            });
            return;
        }

        console.info(`FOLLOW-UP: Adding new comment for ${fileToReview} lines ${newComment.startLine}-${newComment.endLine}`);
        await this._pullRequest.AddComment(fileToReview, newComment.comment, newComment.startLine, newComment.endLine, {
            model: modelUsed,
            extensionVersion,
            kind: 'followup-new'
        });
    }

    private static normalizeCommentPath(fileName: string): string {
        return fileName.replace(/^\/+/, '');
    }

    private static hasChangedLineInRange(startLine: number, endLine: number, changedLines: Set<number>, padding: number = 1): boolean {
        if (changedLines.size === 0) {
            return false;
        }

        const normalizedStart = Math.min(startLine, endLine) - padding;
        const normalizedEnd = Math.max(startLine, endLine) + padding;
        for (const line of changedLines) {
            if (line >= normalizedStart && line <= normalizedEnd) {
                return true;
            }
        }

        return false;
    }

    // Joins each file's numbered diff into one text block, in the same "--- file ---"
    // format the legacy summary/line-review prompts expect. Shared by the legacy
    // engine's first/follow-up summary generation and the OCR-hybrid summary path.
    private static async buildNumberedDiff(repository: Repository, files: string[]): Promise<string> {
        let combined = '';
        for (const file of files) {
            const enhancedDiff = await repository.GetEnhancedDiff(file);
            if (enhancedDiff.numberedDiff && enhancedDiff.numberedDiff.length > 0) {
                const numberedDiffText = enhancedDiff.numberedDiff.join('\n');
                combined += `\n\n--- ${file} ---\n${numberedDiffText}`;
                console.info(`Diff collected for ${file}: +${enhancedDiff.addedLines.length}/-${enhancedDiff.removedLines.length}`);
            } else {
                console.warn(`No enhanced diff content found for file: ${file}`);
            }
        }
        return combined;
    }

    // Evaluates one file's prior AI comment threads against the latest diff and, when
    // eligible, runs a follow-up review to acknowledge+resolve fixed issues or refine/add
    // comments. Shared by the legacy engine's per-file line-review loop and the OCR-hybrid
    // pre-pass — both need the same "was this already-flagged issue fixed by the latest
    // push" logic regardless of which engine reviews fresh lines.
    private static async runFollowUpReviewForFile(
        fileToReview: string,
        prevThreads: any[],
        changedLineNumbers: Set<number>,
        numberedDiffText: string,
        fileReviewContext: string,
        chatCompletion: ChatCompletion,
        modelUsed: string,
        extensionVersion: string
    ): Promise<{ ranFollowUp: boolean; promptTokens: number; completionTokens: number }> {
        if (prevThreads.length === 0) {
            console.info(`FOLLOW-UP: No prior AI threads for ${fileToReview}; running normal line-by-line review.`);
            return { ranFollowUp: false, promptTokens: 0, completionTokens: 0 };
        }

        const eligibleThreads = prevThreads.filter((thread: any) => {
            if (typeof thread?.id !== 'number') {
                return false;
            }

            // Only active threads are eligible for automated follow-up resolution.
            if (!this.isThreadActive(thread)) {
                return false;
            }

            const startLine = thread?.threadContext?.rightFileStart?.line ?? thread?.threadContext?.leftFileStart?.line;
            const rawEndLine = thread?.threadContext?.rightFileEnd?.line ?? thread?.threadContext?.leftFileEnd?.line;
            if (typeof startLine !== 'number' || typeof rawEndLine !== 'number') {
                return false;
            }

            // rightFileEnd can be exclusive in some payloads. Check both.
            const endLineCandidates = [rawEndLine, rawEndLine - 1]
                .filter((line, index, arr) => Number.isFinite(line) && arr.indexOf(line) === index);
            return endLineCandidates.some((endLine) =>
                Main.hasChangedLineInRange(startLine, endLine, changedLineNumbers, 2)
            );
        });

        if (eligibleThreads.length === 0) {
            console.info(`FOLLOW-UP: ${fileToReview} has prior AI threads (${prevThreads.length}), but none touch changed lines. Keeping existing threads unchanged.`);
            return { ranFollowUp: false, promptTokens: 0, completionTokens: 0 };
        }

        console.info(`FOLLOW-UP: Running follow-up review for ${fileToReview} (eligible threads: ${eligibleThreads.length}/${prevThreads.length})`);
        // Build structured thread input for the model
        const priorThreadsStructured = eligibleThreads.map((t: any) => {
            const startLine = t?.threadContext?.rightFileStart?.line ?? t?.threadContext?.leftFileStart?.line;
            const endLine = t?.threadContext?.rightFileEnd?.line ?? t?.threadContext?.leftFileEnd?.line;
            const comments = Array.isArray(t?.comments) ? t.comments.filter((c: any) => !!c?.content).map((c: any) => String(c.content)) : [];
            return {
                threadId: t.id,
                startLine: typeof startLine === 'number' ? startLine : undefined,
                endLine: typeof endLine === 'number' ? endLine : undefined,
                comments
            };
        });

        const followUp = await chatCompletion.PerformFollowUpReview(priorThreadsStructured, numberedDiffText, fileToReview, fileReviewContext);

        const allowedThreadIds = new Set<number>(eligibleThreads.map((thread: any) => thread.id));
        const acknowledgements = followUp.acknowledgements.filter(ack => allowedThreadIds.has(ack.threadId));
        const resolvedThreadIds = followUp.resolvedThreadIds.filter(threadId => allowedThreadIds.has(threadId));

        // For acknowledged/resolved threads, post acknowledgement and resolve
        for (const ack of acknowledgements) {
            const thread = eligibleThreads.find((t: any) => t.id === ack.threadId);
            if (!thread) continue;
            const parentId = Array.isArray(thread?.comments) && thread.comments.length > 0
                ? thread.comments[thread.comments.length - 1].id
                : undefined;
            console.info(`FOLLOW-UP: Acknowledging and resolving thread ${ack.threadId}`);
            if (ack.message && ack.message.trim().length > 0) {
                await this._pullRequest.ReplyToThread(ack.threadId, ack.message, parentId, {
                    model: modelUsed,
                    extensionVersion,
                    kind: 'followup-reply'
                });
            }
            await this._pullRequest.ResolveThread(ack.threadId, 2);
        }

        // Resolve any additional threads flagged as resolved (without acknowledgement text).
        // Still leave a minimal bot marker reply so adoption tracking can attribute this
        // resolution to our own follow-up confirmation rather than a human's manual resolve.
        const ackedThreadIds = new Set(acknowledgements.map(a => a.threadId));
        for (const resolvedId of resolvedThreadIds) {
            if (ackedThreadIds.has(resolvedId)) continue;
            console.info(`FOLLOW-UP: Resolving thread ${resolvedId} (no acknowledgement message).`);
            const thread = eligibleThreads.find((t: any) => t.id === resolvedId);
            const parentId = Array.isArray(thread?.comments) && thread.comments.length > 0
                ? thread.comments[thread.comments.length - 1].id
                : undefined;
            await this._pullRequest.ReplyToThread(resolvedId, 'Looks resolved based on the latest changes.', parentId, {
                model: modelUsed,
                extensionVersion,
                kind: 'followup-reply'
            });
            await this._pullRequest.ResolveThread(resolvedId, 2);
        }

        // Do NOT reply to unresolved threads; leave them as-is

        // Post follow-up comments either as replies on existing threads or as fresh PR comments.
        if (followUp.newComments && followUp.newComments.length > 0) {
            for (const nc of followUp.newComments) {
                if (nc.startLine > 0 && nc.endLine > 0 && nc.comment && nc.comment.indexOf('NO_COMMENT') < 0) {
                    await this.postFollowUpComment(fileToReview, eligibleThreads, nc, modelUsed, extensionVersion);
                }
            }
        }

        return { ranFollowUp: true, promptTokens: followUp.promptTokens, completionTokens: followUp.completionTokens };
    }

    private static async runOcrReview(options: RunOcrReviewOptions): Promise<void> {
        const {
            baseRef, headRef, sourceRepoPath, filesToReview, reviewContext, additionalPrompts,
            ocrCommand, modelUsed, extensionVersion, addCostToComments, maxCommentsPerFile,
            promptTokensPricePerMillionTokens, completionTokensPricePerMillionTokens, legacySummary,
            mode, filesWithPriorFeedback, followUpMinSeverityRank, followUpMinSeverityLabel
        } = options;

        const allowedFiles = new Set(filesToReview.map(fileName => Main.normalizeCommentPath(fileName)));
        // FOLLOW-UP acceptance policy, told to OCR itself: a push that adequately addresses
        // previously-flagged feedback shouldn't trigger an open-ended new hunt over the same
        // area. This is advisory (OCR still decides what to report) -- the hard backstop is
        // the severity-rank filter applied to dedupedComments below.
        const followUpAcceptancePolicy = mode === 'followup'
            ? 'FOLLOW-UP REVIEW POLICY: This diff is a follow-up push, likely addressing feedback from a prior review pass. Once the original material risk that was flagged has been adequately addressed, and the fix does not introduce another independently material issue, accept the fix and do not raise further comments on that area -- do not restate the original concern, and do not add new low-stakes nitpicks nearby just because the file is open for review again.'
            : null;
        const ocrBackground = [reviewContext, additionalPrompts.trim(), followUpAcceptancePolicy]
            .filter((part): part is string => !!part && part.trim().length > 0)
            .join('\n\n');

        console.info(`OCR review engine selected. Running "${ocrCommand} review --from ${baseRef} --to ${headRef} --format json --audience agent".`);
        if (ocrBackground.trim().length > 0) {
            console.info(`OCR background context length: ${ocrBackground.length} chars.`);
        }

        const ocr = new OcrReviewAdapter({
            repoPath: sourceRepoPath,
            command: ocrCommand
        });

        let reviewResult;
        try {
            reviewResult = await ocr.review(baseRef, headRef, ocrBackground);
        } catch (error) {
            console.error(`OCR review failed: ${error}`);
            tl.setResult(tl.TaskResult.Failed, `OCR review failed: ${error}`);
            return;
        }

        const filteredComments = reviewResult.comments.filter(comment =>
            allowedFiles.size === 0 || allowedFiles.has(Main.normalizeCommentPath(comment.fileName))
        );

        console.info(`OCR produced ${reviewResult.comments.length} inline comments; ${filteredComments.length} match the current file filters.`);

        // Fetched once and reused below for the sticky summary lookup and the
        // overlap-based dedup of line comments; PullRequest caches the underlying call.
        const threads = await this._pullRequest.GetThreads();
        const buildServiceName = getBuildServiceName();

        // Adoption tracking piggybacks on follow-up review's own resolution signal, so it's
        // only meaningful (and only computed) when the hybrid summary engine is enabled --
        // plain OCR mode never runs follow-up review and would otherwise show a permanent 0%.
        const adoptionStats = legacySummary ? Main.computeAdoptionStats(threads, buildServiceName) : null;
        if (adoptionStats) {
            Main.emitAdoptionMetrics(adoptionStats);
        }

        const activeRangesByFile = Main.collectActiveLineCommentRangesByFile(threads, buildServiceName);
        let skippedAsDuplicate = 0;
        const dedupedComments = filteredComments.filter(comment => {
            const normalizedFileName = Main.normalizeCommentPath(comment.fileName);
            const ranges = activeRangesByFile.get(normalizedFileName);
            if (!ranges || ranges.length === 0) {
                return true;
            }
            if (Main.overlapsExistingRange(comment.startLine, comment.endLine, ranges)) {
                skippedAsDuplicate++;
                return false;
            }
            return true;
        });
        if (skippedAsDuplicate > 0) {
            console.info(`OCR: Skipped ${skippedAsDuplicate} comment(s) overlapping existing active review threads (avoiding duplicate feedback).`);
        }

        // FOLLOW-UP acceptance policy (deterministic backstop): for a file that already had
        // prior AI feedback, don't let this push accumulate below-threshold nitpicks once the
        // original material risk is presumed addressed (it no longer overlaps an active
        // thread -- see the dedup filter above, which already removed still-open matches).
        // A finding at or above followUpMinSeverityRank is treated as an independently
        // material issue introduced by the fix and still gets posted.
        let acceptedComments = dedupedComments;
        if (mode === 'followup' && filesWithPriorFeedback && filesWithPriorFeedback.size > 0 && followUpMinSeverityRank !== undefined) {
            let skippedBelowFloor = 0;
            acceptedComments = dedupedComments.filter(comment => {
                const normalizedFileName = Main.normalizeCommentPath(comment.fileName);
                if (!filesWithPriorFeedback.has(normalizedFileName)) {
                    return true;
                }
                if (ocrSeverityRank(comment.severity) >= followUpMinSeverityRank) {
                    return true;
                }
                skippedBelowFloor++;
                return false;
            });
            if (skippedBelowFloor > 0) {
                console.info(`OCR: Skipped ${skippedBelowFloor} comment(s) below the follow-up acceptance threshold (${followUpMinSeverityLabel ?? followUpMinSeverityRank}) on file(s) with prior AI feedback -- treating the original flagged risk as adequately addressed.`);
            }
        }

        if (reviewResult.status && reviewResult.status !== 'success') {
            console.warn(`OCR reported status "${reviewResult.status}" with ${reviewResult.warnings.length} warning(s).`);
            for (const warning of reviewResult.warnings) {
                console.warn(`OCR warning [${warning.type}] ${warning.file}: ${warning.message}`);
            }
        }

        // Prefer a narrative summary from the legacy Azure OpenAI engine (grounded in OCR's
        // own findings + the PR's title/description) when the hybrid summary is enabled;
        // fall back to OCR's own short run summary if it's disabled or the call fails.
        let baseSummaryText: string | null = null;
        let legacyNarrativeUsed = false;
        let legacySummaryPromptTokens = 0;
        let legacySummaryCompletionTokens = 0;

        if (legacySummary) {
            const findingsText = formatOcrFindingsForSummary(acceptedComments as OcrReviewComment[]);
            const contextParts = [
                reviewContext,
                (legacySummary.pullRequestTitle || legacySummary.pullRequestDescription)
                    ? `## Pull Request description (author-provided)\nTitle: ${legacySummary.pullRequestTitle || '(none)'}\n${legacySummary.pullRequestDescription || ''}`.trim()
                    : '',
                findingsText
                    ? `## Automated line-level findings (already posted as inline PR comments by OCR — summarize themes/counts, do not restate each one)\n${findingsText}`
                    : ''
            ].filter(part => part.trim().length > 0).join('\n\n');

            try {
                const legacySummaryResult = legacySummary.mode === 'first'
                    ? await legacySummary.chatCompletion.GenerateSummary(legacySummary.fullNumberedDiff, 'Full Enhanced Diff', contextParts)
                    : await legacySummary.chatCompletion.GenerateIncrementalSummary(legacySummary.fullNumberedDiff, legacySummary.previousSummaryContent, 'Incremental Changes', contextParts);

                legacySummaryPromptTokens = legacySummaryResult.promptTokens;
                legacySummaryCompletionTokens = legacySummaryResult.completionTokens;

                if (legacySummaryResult.summary && legacySummaryResult.summary.indexOf('NO_COMMENT') < 0) {
                    baseSummaryText = legacySummaryResult.summary;
                    legacyNarrativeUsed = true;
                }
            } catch (error) {
                console.error(`Failed to generate narrative summary via the Azure OpenAI hybrid path; falling back to OCR's own summary: ${error}`);
            }
        }

        if (baseSummaryText === null && reviewResult.summary && reviewResult.summary.indexOf('NO_COMMENT') < 0) {
            baseSummaryText = reviewResult.summary;
        }

        if (baseSummaryText !== null) {
            let summaryComment = baseSummaryText;

            if (reviewResult.status && reviewResult.status !== 'success') {
                const errorCount = reviewResult.warnings.filter(w => w.type === 'subtask_error').length;
                if (errorCount > 0) {
                    summaryComment += `\n\n⚠️ _${errorCount} file(s) had review errors (status: ${reviewResult.status})_`;
                } else if (reviewResult.warnings.length > 0) {
                    summaryComment += `\n\n⚠️ _OCR reported ${reviewResult.warnings.length} warning(s) (status: ${reviewResult.status})_`;
                } else {
                    summaryComment += `\n\n⚠️ _OCR status: ${reviewResult.status}_`;
                }
            }

            if (addCostToComments) {
                const ocrTokens = reviewResult.tokenUsage;
                const legacyInputTokens = legacySummary ? legacySummary.promptTokensSoFar + legacySummaryPromptTokens : 0;
                const legacyOutputTokens = legacySummary ? legacySummary.completionTokensSoFar + legacySummaryCompletionTokens : 0;
                const totalInputTokens = (ocrTokens?.inputTokens ?? 0) + legacyInputTokens;
                const totalOutputTokens = (ocrTokens?.outputTokens ?? 0) + legacyOutputTokens;
                const engineLabel = legacySummary ? `${modelUsed} + ${legacySummary.modelUsed}` : modelUsed;

                if (totalInputTokens > 0 || totalOutputTokens > 0) {
                    if (promptTokensPricePerMillionTokens !== 0 || completionTokensPricePerMillionTokens !== 0) {
                        const promptTokensCost = totalInputTokens * (promptTokensPricePerMillionTokens / 1000000);
                        const completionTokensCost = totalOutputTokens * (completionTokensPricePerMillionTokens / 1000000);
                        const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);
                        summaryComment += `\n\n💰 _It cost $${totalCostString} to create this review (${engineLabel})_`;
                        summaryComment += `\n💵 Input Tokens: ${totalInputTokens} (${promptTokensCost.toFixed(6)} $)`;
                        summaryComment += `\n💵 Output Tokens: ${totalOutputTokens} (${completionTokensCost.toFixed(6)} $)`;
                    } else {
                        summaryComment += `\n\n🤖 _Review engine: ${engineLabel}; ${totalInputTokens + totalOutputTokens} tokens used (${totalInputTokens} in / ${totalOutputTokens} out); configure token pricing inputs to see cost._`;
                    }
                } else {
                    summaryComment += `\n\n🤖 _Review engine: ${engineLabel}; token usage was not reported for this run._`;
                }
            }

            if (adoptionStats && adoptionStats.total > 0) {
                summaryComment += `\n\n${Main.formatAdoptionStats(adoptionStats)}`;
            }

            console.info(legacyNarrativeUsed ? 'Completed narrative summary via the Azure OpenAI hybrid path.' : 'Completed summary review from OCR output.');
            const existingSummary = Main.findLatestSummaryComment(threads, buildServiceName);
            if (existingSummary) {
                console.info(`Updating existing OCR summary comment (thread ${existingSummary.threadId}) instead of posting a new one.`);
                await this._pullRequest.UpdateComment(existingSummary.threadId, existingSummary.commentId, summaryComment, {
                    model: modelUsed,
                    extensionVersion,
                    kind: 'summary'
                });
            } else {
                await this._pullRequest.AddComment("", summaryComment, 1, 1, {
                    model: modelUsed,
                    extensionVersion,
                    kind: 'summary'
                });
            }
        }

        if (acceptedComments.length > 0) {
            const commentsByFile = new Map<string, typeof acceptedComments>();
            for (const comment of acceptedComments) {
                const normalizedFileName = Main.normalizeCommentPath(comment.fileName);
                const current = commentsByFile.get(normalizedFileName) ?? [];
                current.push(comment);
                commentsByFile.set(normalizedFileName, current);
            }

            for (const [fileName, comments] of commentsByFile.entries()) {
                // Prioritize by severity so a per-file cap keeps the most important findings.
                const prioritized = [...comments].sort((a, b) => ocrSeverityRank(b.severity) - ocrSeverityRank(a.severity));
                const capped = maxCommentsPerFile > 0 ? prioritized.slice(0, maxCommentsPerFile) : prioritized;

                for (const comment of capped) {
                    if (comment.startLine > 0 && comment.endLine > 0 && comment.comment && comment.comment.indexOf('NO_COMMENT') < 0) {
                        const badge = buildOcrCommentBadge(comment);
                        const commentBody = badge ? `${badge}\n${comment.comment}` : comment.comment;
                        console.info(`OCR: Adding comment for ${fileName} from line ${comment.startLine} to ${comment.endLine}`);
                        await this._pullRequest.AddComment(fileName, commentBody, comment.startLine, comment.endLine, {
                            model: modelUsed,
                            extensionVersion,
                            kind: 'line'
                        });
                    }
                }
            }
        } else {
            console.info('OCR produced no inline comments for the filtered files.');
        }

        tl.setResult(tl.TaskResult.Succeeded, 'Pull Request reviewed.');
    }

    public static async Main(): Promise<void> {
        // Check if the pipeline was triggered by a Pull Request
        if (tl.getVariable('Build.Reason') !== 'PullRequest') {
            tl.setResult(tl.TaskResult.Skipped, "This task must only be used when triggered by a Pull Request.");
            return; // Exit if not triggered by Pull Request
        }

        // Ensure that the OAuth token access is allowed
        if (!tl.getVariable('System.AccessToken')) {
            tl.setResult(tl.TaskResult.Failed, "'Allow Scripts to Access OAuth Token' must be enabled. See https://learn.microsoft.com/en-us/azure/devops/pipelines/build/options?view=azure-devops#allow-scripts-to-access-the-oauth-token for more information");
            return; // Exit if OAuth token is not available
        }

        // Retrieve necessary inputs for Azure OpenAI configuration
        const extensionVersion = '5.1.4';
        const reviewEngine = (tl.getInput('reviewEngine', false) || 'azureOpenAI').trim();
        const isOcrEngine = reviewEngine.toLowerCase() === 'ocr';
        const ocrSummaryEngine = (tl.getInput('ocrSummaryEngine', false) || 'ocr').trim();
        // Hybrid mode: OCR still does line-by-line, but the legacy Azure OpenAI engine writes
        // the narrative summary (grounded in OCR's findings + PR notes) and runs follow-up
        // review on prior AI comment threads. Requires Azure OpenAI creds even under OCR.
        const useLegacySummaryForOcr = isOcrEngine && ocrSummaryEngine.toLowerCase() === 'azureopenai';
        // Azure OpenAI inputs are needed for the legacy engine, or for OCR when it's using the
        // legacy engine's hybrid summary/follow-up review; OCR alone brings its own LLM config.
        const requireAzureOpenAiCreds = !isOcrEngine || useLegacySummaryForOcr;
        const endpointUrl = tl.getInput('azureOpenAiDeploymentEndpointUrl', requireAzureOpenAiCreds) ?? '';
        const apiKey = tl.getInput('azureOpenAiApiKey', requireAzureOpenAiCreds) ?? '';
        const apiVersion = tl.getInput('azureOpenAiApiVersion', requireAzureOpenAiCreds) ?? '';
        const fileExtensions = tl.getInput('fileExtensions', false);
        const filesToExclude = tl.getInput('fileExcludes', false);
        const foldersToExclude = tl.getInput('folderExcludes', false);
        const additionalPrompts = (tl.getInput('additionalPrompts', false) ?? '').trim();
        const repoInstructionFiles = (tl.getInput('repoInstructionFiles', false) || 'AGENTS.md,.ai-review.md')
            .split(',')
            .map(fileName => fileName.trim())
            .filter(Boolean);
        const ocrCommand = (tl.getInput('ocrCommand', false) || 'ocr').trim() || 'ocr';
        const ocrMaxCommentsPerFile = parseNonNegativeIntInput('ocrMaxCommentsPerFile', 2); // 0 = no cap
        // FOLLOW-UP acceptance policy: once a file already has prior AI feedback, a follow-up
        // push that adequately addresses it shouldn't keep accumulating below-threshold
        // nitpicks. 'none' restores the old behavior of posting every OCR finding regardless.
        const ocrFollowUpMinSeverityInput = (tl.getInput('ocrFollowUpMinSeverity', false) || 'high').trim().toLowerCase();
        const ocrFollowUpMinSeverityRank = ocrFollowUpMinSeverityInput === 'none' ? undefined : ocrSeverityRank(ocrFollowUpMinSeverityInput);
        // Scopes OCR's own diff to the incremental change since the previous iteration when in
        // FOLLOW-UP mode, instead of re-reviewing the full cumulative PR diff every push. Set to
        // false to restore the old always-full-diff behavior.
        const _ocrFollowUpIncrementalDiffInput = tl.getInput('ocrFollowUpIncrementalDiff', false);
        const ocrFollowUpIncrementalDiff: boolean = _ocrFollowUpIncrementalDiffInput !== undefined
            ? tl.getBoolInput('ocrFollowUpIncrementalDiff', false)
            : true;
        const sourceRepoPath = tl.getInput('sourceRepoPath', false) ?? '.';
        const includeRepoContextRaw = tl.getInput('includeRepoContext', false);
        const includeRepoContext = includeRepoContextRaw === undefined || includeRepoContextRaw === ''
            ? true
            : tl.getBoolInput('includeRepoContext', false);
        const repoContextMaxTokens = parsePositiveIntInput('repoContextMaxTokens', 6000);
        const fileContextLines = parsePositiveIntInput('fileContextLines', 80);
        const promptTokensPricePerMillionTokens = parseFloat(tl.getInput('promptTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for prompts
        const completionTokensPricePerMillionTokens = parseFloat(tl.getInput('completionTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for completions
        const maxTokens = parseInt(tl.getInput('maxTokens', false) ?? '16384'); // Maximum tokens
        // Determine if line-by-line review input was provided; default to true when not set
        const _enableInput = tl.getInput('enableLineByLineReview', false);
        const enableLineByLineReview: boolean = _enableInput !== undefined
            ? tl.getBoolInput('enableLineByLineReview', false)
            : true;
        // Determine if follow-up review input was provided; default to true when not set
        const _enableFollowUpInput = tl.getInput('enableFollowUpReview', false);
        const enableFollowUpReview: boolean = _enableFollowUpInput !== undefined
            ? tl.getBoolInput('enableFollowUpReview', false)
            : true;
        const addCostToComments = tl.getBoolInput('addCostToComments', false); // Option to include cost in comments
        const overwriteComments = tl.getInput('overwriteComments', false)!;
        const modelTop_p = parseFloat(tl.getInput('modelTop_p', false) ?? '1.0'); // Model Top_p
        const modelTemperature = parseFloat(tl.getInput('modelTemperature', false) ?? '1.0'); // Model Temperature
        const modelReasoningEffortInput = (tl.getInput('modelReasoningEffort', false) ?? '').trim().toUpperCase();
        let modelReasoningEffort: 'low' | 'medium' | 'high' | undefined;
        if (modelReasoningEffortInput && modelReasoningEffortInput !== 'NONE') {
            if (modelReasoningEffortInput === 'LOW' || modelReasoningEffortInput === 'MEDIUM' || modelReasoningEffortInput === 'HIGH') {
                modelReasoningEffort = modelReasoningEffortInput.toLowerCase() as 'low' | 'medium' | 'high';
            } else {
                console.warn(`Invalid modelReasoningEffort value "${modelReasoningEffortInput}". Ignoring and using model default.`);
            }
        }
        const lowestPriorityToReview = tl.getInput('lowestPriorityToReview', false) || 'HIGH'; // Lowest priority level for line-by-line review


        //Pull the Model Name from the URI
        function getDeploymentName(url: string): string {
            const regex = /deployments\/([^/]+)/;
            const match = regex.exec(url);
            if (match?.[1]) {
                return match[1];
            } else {
                throw new Error("Deployment name not found in the URL");
            }
        }

        // Helper function to determine if a file should receive line-by-line review based on priority
        function shouldReviewFile(filePriority: string, lowestPriority: string): boolean {
            const priorityLevels = { 'HIGH': 3, 'MEDIUM': 2, 'LOW': 1 };
            const filePriorityLevel = priorityLevels[filePriority as keyof typeof priorityLevels] || 0;
            const minPriorityLevel = priorityLevels[lowestPriority as keyof typeof priorityLevels] || 3;
            return filePriorityLevel >= minPriorityLevel;
        }

        function parsePositiveIntInput(name: string, fallback: number): number {
            const value = parseInt(tl.getInput(name, false) ?? '', 10);
            return Number.isFinite(value) && value > 0 ? value : fallback;
        }

        function parseNonNegativeIntInput(name: string, fallback: number): number {
            const raw = tl.getInput(name, false);
            if (raw === undefined || raw.trim() === '') {
                return fallback;
            }
            const value = parseInt(raw, 10);
            return Number.isFinite(value) && value >= 0 ? value : fallback;
        }

        function tokenBudgetToCharacterBudget(tokenBudget: number): number {
            if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
                return 0;
            }

            return tokenBudget * 4;
        }

        // Instantiate Repository and PullRequest objects
        this._repository = new Repository();
        this._pullRequest = new PullRequest();
        const repoContextCharacterBudget = tokenBudgetToCharacterBudget(repoContextMaxTokens);

        // Get the list of changed files to review
        let filesToReview = await this._repository.GetChangedFiles(fileExtensions, filesToExclude, foldersToExclude);

        // Determine iteration mode and gather context for follow-up when applicable
        let previousAiThreadsByFile = new Map<string, any[]>();
        let mode: 'first' | 'followup' = 'first';
        let latestIterationId: number | null = null;
        let previousIterationId: number | null = null;
        let previousIterationSourceCommit: string | null = null;
        let changedPaths: Set<string> | null = null;
        let previousSummaryContent: string | null = null;
        let filesWithPriorFeedback: Set<string> = new Set();
        try {
            const iterations = await this._pullRequest.getIterations();
            const count = iterations?.value?.length || 0;
            console.info(`PR iterations found: ${count}`);
            if (count >= 2) {
                const sorted = [...iterations.value].sort((a: any, b: any) => b.id - a.id);
                latestIterationId = sorted[0].id;
                previousIterationId = sorted[1].id;
                previousIterationSourceCommit = sorted[1]?.sourceRefCommit?.commitId ?? null;
                mode = 'followup';
                console.info(`Operating in FOLLOW-UP mode (latest=${latestIterationId}, previous=${previousIterationId})`);

                const iterChanges = await this._pullRequest.getIterationChanges(previousIterationId!, latestIterationId!);
                const changeEntries = iterChanges?.changeEntries || iterChanges?.value || [];
                console.info(`Iteration changeEntries received: ${Array.isArray(changeEntries) ? changeEntries.length : 0}`);
                if (Array.isArray(changeEntries) && changeEntries.length > 0) {
                    const sample = changeEntries.slice(0, Math.min(5, changeEntries.length)).map((e: any) => ({
                        changeTrackingId: e?.changeTrackingId,
                        changeId: e?.changeId,
                        changeType: e?.changeType,
                        path: e?.item?.path,
                    }));
                    console.info(`Sample changes: ${JSON.stringify(sample)}`);
                }
                changedPaths = new Set<string>();
                for (const entry of changeEntries) {
                    const path: string | undefined = entry?.item?.path;
                    const changeType: string | undefined = entry?.changeType;
                    if (!path || changeType === 'delete') continue;
                    const normalized = path.startsWith('/') ? path.substring(1) : path;
                    changedPaths.add(normalized);
                }
                console.info(`Changed paths since last iteration: ${changedPaths.size}`);

                if (changedPaths.size > 0) {
                    const beforeCount = filesToReview.length;
                    filesToReview = filesToReview.filter(f => changedPaths!.has(f));
                    console.info(`Incremental filter applied: ${filesToReview.length}/${beforeCount} files to review (changed only).`);
                } else {
                    console.warn('FOLLOW-UP: Iteration compare returned no changed file paths; skipping incremental review to avoid re-reviewing the full PR.');
                    filesToReview = [];
                }

                if (filesToReview.length > 0) {
                    // Gather previous AI threads by file and capture prior summary.
                    // Azure DevOps thread iterationContext is not reliable for follow-up replies, so use embedded AI metadata instead.
                    const threads = await this._pullRequest.GetThreads();
                    const buildServiceName = getBuildServiceName();
                    console.info(`Scanning ${threads?.length ?? 0} PR threads for prior AI comments...`);
                    previousAiThreadsByFile = this.collectPriorAiThreadsByFile(threads, buildServiceName, latestIterationId!);
                    previousSummaryContent = this.selectPreviousSummaryContent(threads, buildServiceName, latestIterationId!);
                    if (previousSummaryContent) {
                        console.info(`Captured previous AI summary from metadata-tagged general thread.`);
                    }
                    console.info(`Collected previous AI threads for ${previousAiThreadsByFile.size} files.`);
                    filesWithPriorFeedback = new Set(
                        Array.from(previousAiThreadsByFile.keys()).map(fileName => Main.normalizeCommentPath(fileName))
                    );
                }
            } else {
                mode = 'first';
                console.info(`Operating in FIRST-ITERATION mode.`);
            }
        } catch (e) {
            console.warn(`Iteration context discovery failed, defaulting to FIRST-ITERATION mode. Error: ${e}`);
            mode = 'first';
        }

        // Early exit if no files to review
        if (!filesToReview || filesToReview.length === 0) {
            console.info("No files found to review based on the specified filters.");
            tl.setResult(tl.TaskResult.Skipped, "No files found to review.");
            return;
        }

        const summaryReviewContext = includeRepoContext
            ? this._repository.GetRepositoryReviewContext(undefined, repoInstructionFiles, true, repoContextCharacterBudget)
            : '';
        if (summaryReviewContext) {
            console.info(`Loaded repository review context for summary (${summaryReviewContext.length} chars).`);
        } else {
            console.info(`No repository review context found for summary.`);
        }

        // Instantiate the Azure OpenAI client + ChatCompletion once, whenever the legacy engine
        // is active (either as the primary review engine, or as the OCR-hybrid summary/follow-up
        // engine). Under the OCR hybrid, line-level detail already comes from OCR, so the summary
        // is kept compact regardless of enableLineByLineReview.
        let legacyChatCompletion: ChatCompletion | null = null;
        let legacyModelUsed = 'Unknown';
        if (requireAzureOpenAiCreds) {
            const client = new AzureOpenAI({
                endpoint: endpointUrl,
                apiKey: apiKey,
                apiVersion: apiVersion,
            });

            try {
                legacyModelUsed = getDeploymentName(endpointUrl);
            } catch (error) {
                console.warn(`Failed to extract deployment name from URL: ${error}`);
                legacyModelUsed = "Unknown";
            }

            console.info("Deployment Name:", legacyModelUsed);
            console.info(`Model Reasoning Effort: ${modelReasoningEffort ?? 'default'}`);

            legacyChatCompletion = new ChatCompletion(
                client,
                tl.getBoolInput('reviewBugs', true),
                tl.getBoolInput('reviewPerformance', true),
                tl.getBoolInput('reviewBestPractices', true),
                additionalPrompts,
                maxTokens,
                modelTop_p,
                modelTemperature,
                modelReasoningEffort,
                filesToReview.length,
                isOcrEngine ? true : enableLineByLineReview
            );
        }

        if (isOcrEngine) {
            const targetBranchName = tl.getVariable('System.PullRequest.TargetBranchName')
                ?? tl.getVariable('System.PullRequest.TargetBranch')?.replace('refs/heads/', '');
            if (!targetBranchName) {
                tl.setResult(tl.TaskResult.Failed, 'Could not determine target branch for OCR review.');
                return;
            }

            if (mode === 'first' && overwriteComments) {
                console.info(`overwriteComments is set; deleting existing PR comments before OCR review.`);
                await this._pullRequest.DeleteComments();
            }

            // FOLLOW-UP: scope OCR's own review to the incremental diff since the previous
            // iteration rather than the full cumulative PR diff. Without this, OCR re-reads
            // every unchanged line in a touched file on every push and -- being an LLM, not an
            // exhaustive/deterministic linter -- can surface "new" findings on code nobody just
            // touched, purely as an artifact of re-running. Falls back to the full diff against
            // the target branch if the previous iteration's commit isn't resolvable locally
            // (shallow fetch, force-push) or the feature is disabled.
            let ocrBaseRef = `origin/${targetBranchName}`;
            if (mode === 'followup' && ocrFollowUpIncrementalDiff && previousIterationSourceCommit) {
                const previousCommitAvailable = await this._repository.CommitExists(previousIterationSourceCommit);
                if (previousCommitAvailable) {
                    ocrBaseRef = previousIterationSourceCommit;
                    console.info(`FOLLOW-UP: Scoping OCR review to the incremental diff since the previous iteration (${previousIterationSourceCommit}) instead of the full PR diff against ${targetBranchName}.`);
                } else {
                    console.warn(`FOLLOW-UP: Previous iteration commit ${previousIterationSourceCommit} is not resolvable in this checkout; falling back to a full-PR OCR diff against ${targetBranchName}.`);
                }
            }

            let legacySummaryOptions: RunOcrReviewLegacySummaryOptions | undefined;
            if (useLegacySummaryForOcr && legacyChatCompletion) {
                const prInfo = await this._pullRequest.GetPullRequestInfo();
                let legacyPromptTokensSoFar = 0;
                let legacyCompletionTokensSoFar = 0;

                // FOLLOW-UP: resolve/reply on prior threads whose issues the latest push may have
                // fixed, before OCR re-reviews the (already-narrowed) changed files from scratch.
                if (mode === 'followup' && enableFollowUpReview) {
                    for (const fileToReview of filesToReview) {
                        const prevThreads = previousAiThreadsByFile.get(fileToReview) || [];
                        if (prevThreads.length === 0) {
                            continue;
                        }
                        try {
                            const enhancedDiff = await this._repository.GetEnhancedDiff(fileToReview);
                            if (!enhancedDiff.diff || enhancedDiff.diff.trim().length === 0) {
                                continue;
                            }
                            const numberedDiffText = enhancedDiff.numberedDiff.join('\n');
                            const changedLineNumbers = new Set<number>(enhancedDiff.addedLines.map(line => line.lineNumber));
                            const repositoryContextForFile = includeRepoContext
                                ? this._repository.GetRepositoryReviewContext(fileToReview, repoInstructionFiles, true, Math.floor(repoContextCharacterBudget * 0.65))
                                : '';
                            const currentFileContext = includeRepoContext
                                ? this._repository.GetCurrentFileContext(fileToReview, Array.from(changedLineNumbers), fileContextLines, Math.floor(repoContextCharacterBudget * 0.35))
                                : '';
                            const fileReviewContext = [
                                repositoryContextForFile,
                                currentFileContext ? `### Current file context: ${fileToReview}\n${currentFileContext}` : ''
                            ].filter(part => part.trim().length > 0).join('\n\n');

                            const followUpOutcome = await Main.runFollowUpReviewForFile(
                                fileToReview,
                                prevThreads,
                                changedLineNumbers,
                                numberedDiffText,
                                fileReviewContext,
                                legacyChatCompletion,
                                legacyModelUsed,
                                extensionVersion
                            );
                            legacyPromptTokensSoFar += followUpOutcome.promptTokens;
                            legacyCompletionTokensSoFar += followUpOutcome.completionTokens;
                        } catch (error) {
                            console.error(`Error running follow-up review for ${fileToReview} under the OCR engine: ${error}`);
                        }
                    }
                }

                legacySummaryOptions = {
                    chatCompletion: legacyChatCompletion,
                    modelUsed: legacyModelUsed,
                    mode,
                    previousSummaryContent,
                    fullNumberedDiff: await Main.buildNumberedDiff(this._repository, filesToReview),
                    pullRequestTitle: prInfo?.title ?? '',
                    pullRequestDescription: prInfo?.description ?? '',
                    promptTokensSoFar: legacyPromptTokensSoFar,
                    completionTokensSoFar: legacyCompletionTokensSoFar
                };
            }

            await this.runOcrReview({
                baseRef: ocrBaseRef,
                headRef: 'HEAD',
                sourceRepoPath,
                filesToReview,
                reviewContext: summaryReviewContext,
                additionalPrompts,
                ocrCommand,
                modelUsed: 'OCR',
                extensionVersion,
                addCostToComments,
                maxCommentsPerFile: ocrMaxCommentsPerFile,
                promptTokensPricePerMillionTokens,
                completionTokensPricePerMillionTokens,
                legacySummary: legacySummaryOptions,
                mode,
                filesWithPriorFeedback,
                followUpMinSeverityRank: ocrFollowUpMinSeverityRank,
                followUpMinSeverityLabel: ocrFollowUpMinSeverityInput
            });
            return;
        }

        this._chatCompletion = legacyChatCompletion!;
        const modelUsed = legacyModelUsed;

        // Clear existing comments based on mode
        if (mode === 'first') {
            if (overwriteComments) {
                console.info(`overwriteComments is set; deleting existing PR comments before review.`);
                await this._pullRequest.DeleteComments();
            }
        } else {
            if (overwriteComments) {
                console.info(`overwriteComments is set but we are in FOLLOW-UP mode; preserving previous comments for context.`);
            }
        }

        // Set progress for the task
        tl.setProgress(0, 'Performing Code Review');

        // Initialize counters for token usage
        let promptTokensTotal = 0;
        let completionTokensTotal = 0;
        let filesSkippedByPriority = 0;

        // Generate appropriate summary based on mode
        let summaryResult: { summary: string, filePriorities: { fileName: string; priority: 'HIGH' | 'MEDIUM' | 'LOW' }[], promptTokens: number, completionTokens: number } =
            { summary: '', filePriorities: [], promptTokens: 0, completionTokens: 0 };
        if (mode === 'first') {
            console.info('FIRST-ITERATION: Generating summary for all files using enhanced numbered diff...');
            let fullNumberedDiff = '';
            try {
                fullNumberedDiff = await Main.buildNumberedDiff(this._repository, filesToReview);
                if (!fullNumberedDiff || fullNumberedDiff.trim().length === 0) {
                    console.info('No diff content found in any files.');
                    tl.setResult(tl.TaskResult.Skipped, 'No code changes to review.');
                    return;
                }
            } catch (error) {
                console.error(`Error building full enhanced diff: ${error}`);
                tl.setResult(tl.TaskResult.Failed, `Failed to retrieve enhanced file diffs: ${error}`);
                return;
            }
            try {
                summaryResult = await this._chatCompletion.GenerateSummary(fullNumberedDiff, 'Full Enhanced Diff', summaryReviewContext);
                promptTokensTotal += summaryResult.promptTokens;
                completionTokensTotal += summaryResult.completionTokens;
            } catch (error) {
                console.error(`Error generating summary: ${error}`);
                tl.setResult(tl.TaskResult.Failed, `Failed to generate code review summary: ${error}`);
                return;
            }
        } else {
            console.info('FOLLOW-UP: Generating incremental summary for changed files only...');
            let incrementalNumberedDiff = '';
            try {
                incrementalNumberedDiff = await Main.buildNumberedDiff(this._repository, filesToReview);
                if (!incrementalNumberedDiff || incrementalNumberedDiff.trim().length === 0) {
                    console.info('No changes detected since last iteration. Skipping review.');
                    tl.setResult(tl.TaskResult.Skipped, 'No incremental changes to review.');
                    return;
                }
            } catch (error) {
                console.error(`Error building incremental enhanced diff: ${error}`);
                tl.setResult(tl.TaskResult.Failed, `Failed to retrieve incremental diffs: ${error}`);
                return;
            }
            try {
                summaryResult = await this._chatCompletion.GenerateIncrementalSummary(incrementalNumberedDiff, previousSummaryContent, 'Incremental Changes', summaryReviewContext);
                promptTokensTotal += summaryResult.promptTokens;
                completionTokensTotal += summaryResult.completionTokens;
            } catch (error) {
                console.error(`Error generating incremental summary: ${error}`);
                tl.setResult(tl.TaskResult.Failed, `Failed to generate incremental summary: ${error}`);
                return;
            }
        }

        // If the enableLineByLineReview option is enabled, do line-by-line reviews
    if (enableLineByLineReview) {
            // For multiple files, use priority-based filtering
            let priorityMap = new Map<string, string>();
            if (filesToReview.length > 1) {
                console.info('Extracting file priorities from summary for smart filtering...');
                const filePriorities = summaryResult.filePriorities;
                filePriorities.forEach(fp => priorityMap.set(fp.fileName, fp.priority));
                console.info('Generating line-by-line reviews for individual files with enhanced diff analysis...');
                console.info(`Priority filter: Only reviewing files with priority ${lowestPriorityToReview} and above`);
            } else {
                console.info('Single file detected - performing detailed line-by-line review...');
            }

            for (let index = 0; index < filesToReview.length; index++) {
                const fileToReview = filesToReview[index];

                // For multiple files, if it is the first review, check priority. For single file, always review
                if (mode === 'first' && filesToReview.length > 1) {
                    const filePriority = priorityMap.get(fileToReview) || 'UNKNOWN';
                    if (filePriority === 'UNKNOWN' || !shouldReviewFile(filePriority, lowestPriorityToReview)) {
                        console.info(`Skipping ${fileToReview} - priority ${filePriority} is below threshold ${lowestPriorityToReview}`);
                        filesSkippedByPriority++;
                        continue;
                    }
                    console.info(`Reviewing ${fileToReview} - priority: ${filePriority}`);
                } else {
                    console.info(`Reviewing ${fileToReview} - detailed review`);
                }

                try {
                    // Get the enhanced diff with structured line data
                    const enhancedDiff = await this._repository.GetEnhancedDiff(fileToReview);

                    // Skip files with no meaningful changes
                    if (!enhancedDiff.diff || enhancedDiff.diff.trim().length === 0) {
                        console.info(`Skipping ${fileToReview} - no diff content`);
                        continue;
                    }

                    // Log enhanced diff insights for debugging
                    console.info(`Enhanced diff analysis for ${fileToReview}: ${enhancedDiff.addedLines.length} additions, ${enhancedDiff.removedLines.length} deletions`);

                    // Use the numbered diff for better AI analysis
                    const numberedDiffText = enhancedDiff.numberedDiff.join('\n');
                    const changedLineNumbers = new Set<number>(
                        enhancedDiff.addedLines.map(line => line.lineNumber)
                    );
                    const repositoryContextForFile = includeRepoContext
                        ? this._repository.GetRepositoryReviewContext(fileToReview, repoInstructionFiles, true, Math.floor(repoContextCharacterBudget * 0.65))
                        : '';
                    const currentFileContext = includeRepoContext
                        ? this._repository.GetCurrentFileContext(fileToReview, Array.from(changedLineNumbers), fileContextLines, Math.floor(repoContextCharacterBudget * 0.35))
                        : '';
                    const fileReviewContextParts = [
                        repositoryContextForFile,
                        currentFileContext ? `### Current file context: ${fileToReview}\n${currentFileContext}` : ''
                    ].filter(part => part.trim().length > 0);
                    const fileReviewContext = fileReviewContextParts.join('\n\n');
                    if (fileReviewContext) {
                        console.info(`Loaded repository review context for ${fileToReview} (${fileReviewContext.length} chars).`);
                    }

                    // FOLLOW-UP mode: run follow-up early when there is prior AI feedback
                    if (mode === 'followup' && enableFollowUpReview) {
                        const prevThreads = previousAiThreadsByFile.get(fileToReview) || [];
                        const followUpOutcome = await Main.runFollowUpReviewForFile(
                            fileToReview,
                            prevThreads,
                            changedLineNumbers,
                            numberedDiffText,
                            fileReviewContext,
                            this._chatCompletion,
                            modelUsed,
                            extensionVersion
                        );
                        promptTokensTotal += followUpOutcome.promptTokens;
                        completionTokensTotal += followUpOutcome.completionTokens;
                        if (followUpOutcome.ranFollowUp) {
                            // Skip normal line-by-line for files where follow-up processing ran.
                            continue;
                        }
                    }

                    // FIRST-ITERATION or follow-up without follow-up enabled: run normal line-by-line
                    console.info(`Processing line-by-line review for file: ${fileToReview}`);
                    const lineReviewResult = await this._chatCompletion.PerformLineByLineReview(
                        numberedDiffText,
                        fileToReview,
                        fileReviewContext
                    );
                    promptTokensTotal += lineReviewResult.promptTokens;
                    completionTokensTotal += lineReviewResult.completionTokens;

                    // Add line-specific comments with enhanced diff validation
                    if (lineReviewResult.comments && lineReviewResult.comments.length > 0) {
                        // Prepare changed line data for validation
                        const allChangedLines = [...enhancedDiff.addedLines, ...enhancedDiff.removedLines]
                            .map(line => line.lineNumber)
                            .sort((a, b) => a - b);

                        if (allChangedLines.length === 0) {
                            console.warn(`No changed lines found for ${fileToReview}, skipping line comments`);
                            continue;
                        }

                        for (const lineComment of lineReviewResult.comments) {
                            if (lineComment.comment && lineComment.comment.indexOf('NO_COMMENT') < 0) {
                                // Enhanced validation using actual diff data
                                if (lineComment.startLine > 0 && lineComment.endLine > 0) {
                                    let validStartLine = lineComment.startLine;
                                    let validEndLine = lineComment.endLine;

                                    console.info(`Adding comment for ${lineComment.fileName} from line ${validStartLine} to ${validEndLine}`);
                                    await this._pullRequest.AddComment(lineComment.fileName, lineComment.comment, validStartLine, validEndLine, {
                                        model: modelUsed,
                                        extensionVersion,
                                        kind: 'line'
                                    });
                                } else {
                                    console.warn(`Skipping comment for ${lineComment.fileName} - invalid line numbers: startLine ${lineComment.startLine}, endLine ${lineComment.endLine}`);
                                }
                            }
                        }
                        console.info(`Completed line review for ${fileToReview} - Added ${lineReviewResult.comments.length} line comments`);
                    } else {
                        console.info(`No line comments generated for ${fileToReview}`);
                    }

                } catch (error) {
                    console.error(`Error processing line-by-line review for ${fileToReview}: ${error}`);
                    // Skip this file and continue with the next one
                }

                // Update progress percentage based on reviewed files
                tl.setProgress(((index + 1) / filesToReview.length) * 100, 'Performing Code Review');
            }
        }

        // If token pricing is specified, compute and log cost details
        if (promptTokensPricePerMillionTokens !== 0 || completionTokensPricePerMillionTokens !== 0) {
            const promptTokensCost = promptTokensTotal * (promptTokensPricePerMillionTokens / 1000000);
            const completionTokensCost = completionTokensTotal * (completionTokensPricePerMillionTokens / 1000000);
            const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);

            // Add ModelName
            console.info(`🤖 Model Used              : ${modelUsed}`);
            console.info(`🤖 Model Temperature       : ${modelTemperature}`);
            console.info(`🤖 Model Top_p             : ${modelTop_p}`);
            console.info(`🤖 Model Reasoning Effort  : ${modelReasoningEffort ?? 'default'}`);


            // Log cost analysis details
            console.info(`--- Cost Analysis ---`);
            console.info(`🪙 Total Prompt Tokens     : ${promptTokensTotal}`);
            console.info(`🪙 Total Completion Tokens : ${completionTokensTotal}`);
            console.info(`💵 Input Tokens Cost       : ${promptTokensCost.toFixed(6)} $`);
            console.info(`💵 Output Tokens Cost      : ${completionTokensCost.toFixed(6)} $`);
            console.info(`💰 Total Cost              : ${totalCostString} $`);
        }

        // Adoption tracking piggybacks on follow-up review's own resolution signal, so it's
        // only meaningful (and only computed) when follow-up review is enabled. Threads are
        // re-fetched here (cache was invalidated by any resolutions above) so this run's own
        // follow-up outcomes are reflected immediately rather than lagging a run behind.
        let adoptionStats: { adopted: number; wontFix: number; pending: number; total: number } | null = null;
        if (enableFollowUpReview) {
            const threadsForAdoption = await this._pullRequest.GetThreads();
            adoptionStats = Main.computeAdoptionStats(threadsForAdoption, getBuildServiceName());
            Main.emitAdoptionMetrics(adoptionStats);
        }

        // Prepare and add the summary comment
        let comment = summaryResult.summary;

        // For single files, we don't need to show the smart review summary
        if (enableLineByLineReview && filesToReview.length > 1) {
            const totalFiles = filesToReview.length;
            const reviewedFiles = totalFiles - filesSkippedByPriority;
            const tokenSavings = Math.round((filesSkippedByPriority / totalFiles) * 100);
            
            comment += `\n\n## 🎯 Smart Review Summary\n`;
            comment += `📊 **Total files changed:** ${totalFiles}\n`;
            comment += `✅ **Files reviewed** (${lowestPriorityToReview}+ priority): ${reviewedFiles}\n`;
            comment += `⏭️ **Files skipped** by priority: ${filesSkippedByPriority}\n`;
            comment += `💡 **Token savings:** ~${tokenSavings}% reduction in line-by-line review tokens`;
        }
        
        if (addCostToComments) {
            // Calculate cost for tokens and add to the comment
            const promptTokensCost = promptTokensTotal * (promptTokensPricePerMillionTokens / 1000000);
            const completionTokensCost = completionTokensTotal * (completionTokensPricePerMillionTokens / 1000000);
            const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);
            comment += `\n\n💰 _It cost $${totalCostString} to create this review_`;
            comment += `\n💵 Input Tokens: ${promptTokensTotal} (${promptTokensCost.toFixed(6)} $)`;
            comment += `\n💵 Output Tokens: ${completionTokensTotal} (${completionTokensCost.toFixed(6)} $)`;
            comment += `\n🤖 _Model used: ${modelUsed}_`;
            comment += `\n✅ _Extension version: ${extensionVersion}_`;
        }

        if (adoptionStats && adoptionStats.total > 0) {
            comment += `\n\n${Main.formatAdoptionStats(adoptionStats)}`;
        }

        // Add comment for the full diff review
        if (summaryResult.summary && summaryResult.summary.indexOf('NO_COMMENT') < 0) {
            console.info(`Completed summary review for ${filesToReview.length} files`);
            await this._pullRequest.AddComment("", comment, 1, 1, {
                model: modelUsed,
                extensionVersion,
                kind: 'summary'
            }); // Add full diff summary comment
        } else {
            console.info(`No comments for full diff summary`);
        }

        // Set the final result of the task as successful
        tl.setResult(tl.TaskResult.Succeeded, "Pull Request reviewed.");
    }
}

if ((require as any).main === module) {
    Main.Main().catch((error) => {
        const message = error instanceof Error ? (error.stack || error.message) : String(error);
        console.error(`Unhandled error during AI code review task execution: ${message}`);
        tl.setResult(tl.TaskResult.Failed, `Unhandled error during AI code review task execution: ${message}`);
    });
}
