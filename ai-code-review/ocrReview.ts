import * as tl from 'azure-pipelines-task-lib/task';
import { execFile as execFileCallback, ExecFileOptionsWithStringEncoding } from 'child_process';
import { promisify } from 'util';

type FilePriority = 'HIGH' | 'MEDIUM' | 'LOW';

export interface OcrReviewComment {
    fileName: string;
    startLine: number;
    endLine: number;
    comment: string;
    // OCR's LlmComment schema (internal/model/review.go): category/severity are omitempty, so absent on older payloads.
    category?: string;
    severity?: string;
}

export interface OcrReviewFilePriority {
    fileName: string;
    priority: FilePriority;
    notes?: string;
}

export interface OcrReviewWarning {
    type: string;
    file: string;
    message: string;
}

export interface OcrTokenUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
}

export interface OcrReviewResult {
    summary: string;
    comments: OcrReviewComment[];
    filePriorities: OcrReviewFilePriority[];
    rawOutput: string;
    // OCR's own reported status ("success" | "completed_with_warnings" | "completed_with_errors").
    status?: string;
    warnings: OcrReviewWarning[];
    tokenUsage?: OcrTokenUsage;
}

interface OcrExecResult {
    stdout: string;
    stderr: string;
}

type OcrExecFileFn = (
    command: string,
    args: string[],
    options: ExecFileOptionsWithStringEncoding
) => Promise<OcrExecResult>;

interface OcrReviewAdapterOptions {
    repoPath: string;
    command?: string;
    timeoutMs?: number;
    execFileFn?: OcrExecFileFn;
}

const DEFAULT_SUMMARY = 'OCR review completed.';
const MAX_COMMENT_CHARACTERS = 500;

// Mirrors OCR's own severity enum (critical/high/medium/low); an unknown or absent
// severity ranks lowest so unclassified comments never outrank classified ones.
const OCR_SEVERITY_RANK: Record<string, number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1
};

export function ocrSeverityRank(severity?: string): number {
    if (!severity) {
        return 0;
    }
    return OCR_SEVERITY_RANK[severity.toLowerCase()] ?? 0;
}

// Byte-matches the badge format used by OCR's own GitHub Action (buildBadge), so the
// same comment reads consistently whether posted via GitHub or this Azure DevOps task.
export function buildOcrCommentBadge(comment: Pick<OcrReviewComment, 'category' | 'severity'>): string {
    const category = comment.category?.trim();
    const severity = comment.severity?.trim();
    if (category && severity) {
        return `[${category} · ${severity}]`;
    }
    if (category) {
        return `[${category}]`;
    }
    if (severity) {
        return `[${severity}]`;
    }
    return '';
}

// Caps the total findings block fed into a narrative summary prompt — findings are
// already-posted inline comments, not the primary input, so this must stay well under
// the full diff's token budget.
const MAX_FINDINGS_SUMMARY_CHARACTERS = 6000;

// Renders OCR's line comments as a compact, file-grouped digest for a narrative summary
// prompt (e.g. the legacy Azure OpenAI engine), so the summary can be grounded in what
// OCR actually found instead of re-deriving it independently from the raw diff.
export function formatOcrFindingsForSummary(comments: Pick<OcrReviewComment, 'fileName' | 'startLine' | 'endLine' | 'comment' | 'category' | 'severity'>[]): string {
    if (comments.length === 0) {
        return '';
    }

    const byFile = new Map<string, typeof comments>();
    for (const comment of comments) {
        const list = byFile.get(comment.fileName) ?? [];
        list.push(comment);
        byFile.set(comment.fileName, list);
    }

    const sections: string[] = [];
    for (const [fileName, fileComments] of byFile.entries()) {
        const lines = fileComments.map(comment => {
            const badge = buildOcrCommentBadge(comment);
            const location = comment.startLine === comment.endLine
                ? `Line ${comment.startLine}`
                : `Lines ${comment.startLine}-${comment.endLine}`;
            const normalizedComment = comment.comment.replace(/\s+/g, ' ').trim();
            return `- ${badge ? `${badge} ` : ''}${location}: ${normalizedComment}`;
        });
        sections.push(`### ${fileName}\n${lines.join('\n')}`);
    }

    let combined = sections.join('\n\n');
    if (combined.length > MAX_FINDINGS_SUMMARY_CHARACTERS) {
        combined = `${combined.slice(0, MAX_FINDINGS_SUMMARY_CHARACTERS).trimEnd()}\n... (truncated; ${comments.length} total findings)`;
    }
    return combined;
}

function normalizeRepoPath(filePath: string): string {
    return filePath
        .replace(/\\/g, '/')
        .replace(/^\.\/+/, '')
        .replace(/^\/+/, '');
}

function trimComment(comment: string, maxLength: number = MAX_COMMENT_CHARACTERS): string {
    const normalized = comment.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) {
        return normalized;
    }

    return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function parsePositiveNumber(value: any): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value);
    }

    if (typeof value === 'string') {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }

    return undefined;
}

function extractText(value: any): string | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }

    if (value && typeof value === 'object') {
        const candidates = ['summary', 'text', 'content', 'message', 'body', 'comment', 'markdown'];
        for (const key of candidates) {
            const nested = extractText(value[key]);
            if (nested) {
                return nested;
            }
        }
    }

    return undefined;
}

function extractJsonCandidate(content: string): string | null {
    const trimmed = content.trim();
    if (!trimmed) {
        return null;
    }

    try {
        JSON.parse(trimmed);
        return trimmed;
    } catch {
        // Continue with wrapper extraction.
    }

    const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fencedMatch?.[1]) {
        const fenced = fencedMatch[1].trim();
        try {
            JSON.parse(fenced);
            return fenced;
        } catch {
            // Continue.
        }
    }

    const firstObject = trimmed.indexOf('{');
    const lastObject = trimmed.lastIndexOf('}');
    if (firstObject >= 0 && lastObject > firstObject) {
        const candidate = trimmed.slice(firstObject, lastObject + 1).trim();
        try {
            JSON.parse(candidate);
            return candidate;
        } catch {
            // Continue.
        }
    }

    const firstArray = trimmed.indexOf('[');
    const lastArray = trimmed.lastIndexOf(']');
    if (firstArray >= 0 && lastArray > firstArray) {
        const candidate = trimmed.slice(firstArray, lastArray + 1).trim();
        try {
            JSON.parse(candidate);
            return candidate;
        } catch {
            // Continue.
        }
    }

    return null;
}

function extractLinesFromComment(raw: any): { startLine: number | undefined; endLine: number | undefined } {
    // OCR emits snake_case (start_line/end_line); camelCase variants are kept for other payload shapes.
    const startLine = parsePositiveNumber(
        raw?.start_line ?? raw?.startLine ?? raw?.lineStart ?? raw?.line_number ?? raw?.lineNumber ?? raw?.line ?? raw?.start
    );
    const endLine = parsePositiveNumber(raw?.end_line ?? raw?.endLine ?? raw?.lineEnd ?? raw?.end);

    if (startLine && endLine) {
        return {
            startLine: Math.min(startLine, endLine),
            endLine: Math.max(startLine, endLine)
        };
    }

    if (startLine) {
        return {
            startLine,
            endLine: endLine ?? startLine
        };
    }

    if (endLine) {
        return {
            startLine: endLine,
            endLine
        };
    }

    const range = Array.isArray(raw?.range) ? raw.range : undefined;
    if (range && range.length >= 2) {
        const rangeStart = parsePositiveNumber(range[0]);
        const rangeEnd = parsePositiveNumber(range[1]);
        if (rangeStart && rangeEnd) {
            return {
                startLine: Math.min(rangeStart, rangeEnd),
                endLine: Math.max(rangeStart, rangeEnd)
            };
        }
    }

    return { startLine: undefined, endLine: undefined };
}

function normalizeComment(raw: any): OcrReviewComment | null {
    const fileName = normalizeRepoPath(
        extractText(raw?.fileName)
        ?? extractText(raw?.filePath)
        ?? extractText(raw?.path)
        ?? extractText(raw?.file)
        ?? extractText(raw?.location?.fileName)
        ?? extractText(raw?.location?.filePath)
        ?? extractText(raw?.location?.path)
        ?? ''
    );

    let comment = trimComment(
        extractText(raw?.comment)
        ?? extractText(raw?.message)
        ?? extractText(raw?.body)
        ?? extractText(raw?.text)
        ?? extractText(raw?.content)
        ?? extractText(raw?.description)
        ?? ''
    );

    const { startLine, endLine } = extractLinesFromComment(raw);

    if (!fileName || !comment || !startLine || !endLine) {
        return null;
    }

    // OCR includes a concrete fix in suggestion_code; keep its formatting in a fenced block.
    const suggestionCode = typeof raw?.suggestion_code === 'string' && raw.suggestion_code.trim().length > 0
        ? raw.suggestion_code.replace(/\s+$/, '')
        : undefined;
    if (suggestionCode) {
        comment += `\n\n**Suggested change:**\n\`\`\`\n${suggestionCode}\n\`\`\``;
    }

    const category = extractText(raw?.category)?.toLowerCase();
    const severity = extractText(raw?.severity)?.toLowerCase();

    return {
        fileName,
        startLine,
        endLine,
        comment,
        ...(category ? { category } : {}),
        ...(severity ? { severity } : {})
    };
}

function normalizeWarning(raw: any): OcrReviewWarning | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const type = extractText(raw.type);
    const message = extractText(raw.message);
    if (!type && !message) {
        return null;
    }

    return {
        type: type ?? 'warning',
        file: normalizeRepoPath(extractText(raw.file) ?? ''),
        message: message ?? ''
    };
}

function normalizeTokenUsage(stats: any): OcrTokenUsage | undefined {
    if (!stats || typeof stats !== 'object') {
        return undefined;
    }

    const inputTokens = parsePositiveNumber(stats.input_tokens) ?? 0;
    const outputTokens = parsePositiveNumber(stats.output_tokens) ?? 0;
    const totalTokens = parsePositiveNumber(stats.total_tokens) ?? (inputTokens + outputTokens);
    if (!inputTokens && !outputTokens && !totalTokens) {
        return undefined;
    }

    const cacheReadTokens = parsePositiveNumber(stats.cache_read_tokens);
    const cacheWriteTokens = parsePositiveNumber(stats.cache_write_tokens);

    return {
        inputTokens,
        outputTokens,
        totalTokens,
        ...(cacheReadTokens ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens ? { cacheWriteTokens } : {})
    };
}

function normalizeFilePriority(raw: any): OcrReviewFilePriority | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const fileName = normalizeRepoPath(
        extractText(raw.fileName)
        ?? extractText(raw.filePath)
        ?? extractText(raw.path)
        ?? extractText(raw.file)
        ?? ''
    );
    const priority = extractText(raw.priority)?.toUpperCase();
    const notes = extractText(raw.notes);

    if (!fileName || (priority !== 'HIGH' && priority !== 'MEDIUM' && priority !== 'LOW')) {
        return null;
    }

    return {
        fileName,
        priority,
        ...(notes ? { notes } : {})
    };
}

function normalizeReviewPayload(parsed: any): OcrReviewResult | null {
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }

    // In --format json mode OCR's `summary` is a stats object ({files_reviewed, comments, total_tokens, ...}),
    // not text. Synthesize a readable summary from it; text fallbacks cover other payload shapes.
    let summary = extractText(parsed.summary)
        ?? extractText(parsed.humanSummary)
        ?? extractText(parsed.reviewSummary)
        ?? extractText(parsed.message);
    if (!summary && parsed.summary && typeof parsed.summary === 'object') {
        const stats = parsed.summary;
        const filesReviewed = parsePositiveNumber(stats.files_reviewed);
        const commentCount = parsePositiveNumber(stats.comments) ?? 0;
        if (filesReviewed) {
            summary = `OCR reviewed ${filesReviewed} file(s) and produced ${commentCount} review comment(s).`;
        }
    }
    summary = summary ?? DEFAULT_SUMMARY;

    const commentSources = [
        parsed.comments,
        parsed.findings,
        parsed.reviewComments,
        parsed.issues,
        parsed.lineComments,
        parsed.recommendations
    ].filter(Array.isArray);

    const comments: OcrReviewComment[] = [];
    for (const source of commentSources) {
        for (const rawComment of source) {
            const normalized = normalizeComment(rawComment);
            if (normalized) {
                comments.push(normalized);
            }
        }
    }

    const filePrioritySources = [
        parsed.filePriorities,
        parsed.priorities,
        parsed.priorityFiles
    ].filter(Array.isArray);

    const filePriorities: OcrReviewFilePriority[] = [];
    for (const source of filePrioritySources) {
        for (const rawPriority of source) {
            const normalized = normalizeFilePriority(rawPriority);
            if (normalized) {
                filePriorities.push(normalized);
            }
        }
    }

    const warnings: OcrReviewWarning[] = Array.isArray(parsed.warnings)
        ? parsed.warnings.map(normalizeWarning).filter((w: OcrReviewWarning | null): w is OcrReviewWarning => w !== null)
        : [];

    const status = extractText(parsed.status);
    const tokenUsage = normalizeTokenUsage(parsed.summary);

    return {
        summary,
        comments,
        filePriorities,
        rawOutput: '',
        warnings,
        ...(status ? { status } : {}),
        ...(tokenUsage ? { tokenUsage } : {})
    };
}

export function normalizeOcrReviewOutput(rawOutput: string): OcrReviewResult {
    const extractedJson = extractJsonCandidate(rawOutput);
    if (!extractedJson) {
        return {
            summary: DEFAULT_SUMMARY,
            comments: [],
            filePriorities: [],
            warnings: [],
            rawOutput
        };
    }

    try {
        const parsed = JSON.parse(extractedJson);
        const normalized = normalizeReviewPayload(parsed);
        if (normalized) {
            return {
                ...normalized,
                rawOutput
            };
        }
    } catch {
        // Fall through to safe fallback.
    }

    return {
        summary: DEFAULT_SUMMARY,
        comments: [],
        filePriorities: [],
        warnings: [],
        rawOutput
    };
}

export class OcrReviewAdapter {
    private readonly _command: string;
    private readonly _repoPath: string;
    private readonly _timeoutMs: number;
    private readonly _execFileFn: OcrExecFileFn;

    constructor(options: OcrReviewAdapterOptions) {
        this._repoPath = options.repoPath;
        this._command = options.command?.trim() || 'ocr';
        this._timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
        this._execFileFn = options.execFileFn ?? promisify(execFileCallback);
    }

    public async review(baseRef: string, headRef: string, background?: string): Promise<OcrReviewResult> {
        const args = ['review', '--from', baseRef, '--to', headRef, '--format', 'json', '--audience', 'agent'];
        const trimmedBackground = background?.trim();
        if (trimmedBackground) {
            args.push('--background', trimmedBackground);
        }

        try {
            const result = await this._execFileFn(this._command, args, {
                cwd: this._repoPath,
                timeout: this._timeoutMs,
                maxBuffer: 20 * 1024 * 1024,
                encoding: 'utf8',
                env: process.env as NodeJS.ProcessEnv
            });

            const combinedOutput = [result.stdout, result.stderr]
                .filter(part => typeof part === 'string' && part.trim().length > 0)
                .join('\n')
                .trim();

            if (!combinedOutput) {
                tl.warning('OCR completed without output. Returning an empty review result.');
                return {
                    summary: DEFAULT_SUMMARY,
                    comments: [],
                    filePriorities: [],
                    warnings: [],
                    rawOutput: ''
                };
            }

            return normalizeOcrReviewOutput(combinedOutput);
        } catch (error: any) {
            const message = error?.stderr?.toString?.().trim?.()
                || error?.message
                || String(error);
            throw new Error(`Failed to run OCR review via "${this._command}": ${message}`);
        }
    }
}
