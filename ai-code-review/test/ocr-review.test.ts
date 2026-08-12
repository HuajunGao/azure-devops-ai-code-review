import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { buildOcrCommentBadge, formatOcrFindingsForSummary, normalizeOcrReviewOutput, ocrSeverityRank, OcrReviewAdapter } from '../ocrReview';

describe('OCR review adapter', () => {
    it('normalizes common OCR JSON payload shapes into inline comments', () => {
        const result = normalizeOcrReviewOutput(JSON.stringify({
            humanSummary: 'Use the imported module instead of duplicating logic.',
            findings: [
                {
                    filePath: '/src/app.py',
                    lineNumber: 12,
                    comment: 'This branch should reuse the existing helper.'
                },
                {
                    fileName: 'src/app.py',
                    startLine: 20,
                    endLine: 22,
                    body: 'The loop is too broad and should be narrowed.'
                }
            ],
            filePriorities: [
                {
                    fileName: 'src/app.py',
                    priority: 'HIGH',
                    notes: 'Critical path'
                }
            ]
        }));

        expect(result.summary).toBe('Use the imported module instead of duplicating logic.');
        expect(result.comments).toEqual([
            {
                fileName: 'src/app.py',
                startLine: 12,
                endLine: 12,
                comment: 'This branch should reuse the existing helper.'
            },
            {
                fileName: 'src/app.py',
                startLine: 20,
                endLine: 22,
                comment: 'The loop is too broad and should be narrowed.'
            }
        ]);
        expect(result.filePriorities).toEqual([
            {
                fileName: 'src/app.py',
                priority: 'HIGH',
                notes: 'Critical path'
            }
        ]);
    });

    it('normalizes real ocr --format json output (snake_case lines, stats summary, suggestion_code)', () => {
        // Captured from a live run of @alibaba-group/open-code-review:
        // ocr review --from base --to HEAD --format json --audience agent
        const raw = readFileSync(join(__dirname, 'fixtures', 'ocr-real-output.json'), 'utf8');

        const result = normalizeOcrReviewOutput(raw);

        expect(result.summary).toBe('OCR reviewed 1 file(s) and produced 3 review comment(s).');
        expect(result.comments).toHaveLength(3);
        expect(result.comments[0].fileName).toBe('userService.ts');
        expect(result.comments[0].startLine).toBe(4);
        expect(result.comments[0].endLine).toBe(4);
        expect(result.comments[1].startLine).toBe(13);
        expect(result.comments[1].endLine).toBe(16);
        for (const comment of result.comments) {
            expect(comment.comment).toContain('**Suggested change:**');
        }
    });

    it('parses status, warnings, and token usage from OCR JSON output', () => {
        const result = normalizeOcrReviewOutput(JSON.stringify({
            status: 'completed_with_errors',
            summary: {
                files_reviewed: 2,
                comments: 1,
                total_tokens: 500,
                input_tokens: 300,
                output_tokens: 200,
                cache_read_tokens: 50
            },
            warnings: [
                { type: 'subtask_error', file: '/src/broken.ts', message: 'LLM completion error: timeout' }
            ],
            comments: [
                { path: 'src/app.ts', start_line: 1, end_line: 1, content: 'Looks fine.' }
            ]
        }));

        expect(result.status).toBe('completed_with_errors');
        expect(result.warnings).toEqual([
            { type: 'subtask_error', file: 'src/broken.ts', message: 'LLM completion error: timeout' }
        ]);
        expect(result.tokenUsage).toEqual({
            inputTokens: 300,
            outputTokens: 200,
            totalTokens: 500,
            cacheReadTokens: 50
        });
    });

    it('defaults to an empty warnings array and no status/tokenUsage when absent', () => {
        const result = normalizeOcrReviewOutput(JSON.stringify({
            summary: 'All good.',
            comments: []
        }));

        expect(result.status).toBeUndefined();
        expect(result.warnings).toEqual([]);
        expect(result.tokenUsage).toBeUndefined();
    });

    it('extracts JSON from fenced OCR output and falls back safely on malformed text', () => {
        const fenced = normalizeOcrReviewOutput([
            'OCR progress line',
            '```json',
            JSON.stringify({
                summary: 'Fenced summary.',
                comments: []
            }),
            '```'
        ].join('\n'));

        expect(fenced.summary).toBe('Fenced summary.');
        expect(fenced.comments).toEqual([]);

        const malformed = normalizeOcrReviewOutput('OCR could not format this payload.');
        expect(malformed.summary).toBe('OCR review completed.');
        expect(malformed.comments).toEqual([]);
    });

    it('runs the OCR CLI with the expected diff arguments and repo cwd', async () => {
        const execFileFn = vi.fn().mockResolvedValue({
            stdout: JSON.stringify({
                summary: 'CLI summary.',
                comments: []
            }),
            stderr: ''
        });

        const adapter = new OcrReviewAdapter({
            repoPath: '/tmp/example-repo',
            command: 'ocr',
            execFileFn
        });

        const result = await adapter.review('origin/main', 'HEAD', 'repo background');

        expect(execFileFn).toHaveBeenCalledWith(
            'ocr',
            [
                'review',
                '--from',
                'origin/main',
                '--to',
                'HEAD',
                '--format',
                'json',
                '--audience',
                'agent',
                '--background',
                'repo background'
            ],
            expect.objectContaining({
                cwd: '/tmp/example-repo'
            })
        );
        expect(result.summary).toBe('CLI summary.');
    });

    it('captures category and severity from OCR comments when present', () => {
        const result = normalizeOcrReviewOutput(JSON.stringify({
            summary: 'Summary.',
            comments: [
                { path: 'src/app.ts', start_line: 1, end_line: 1, content: 'SQL injection risk.', category: 'Security', severity: 'Critical' },
                { path: 'src/app.ts', start_line: 5, end_line: 5, content: 'Style nit.' }
            ]
        }));

        expect(result.comments[0].category).toBe('security');
        expect(result.comments[0].severity).toBe('critical');
        expect(result.comments[1].category).toBeUndefined();
        expect(result.comments[1].severity).toBeUndefined();
    });

    it('ranks known severities and falls back to 0 for unknown/absent severity', () => {
        expect(ocrSeverityRank('critical')).toBe(4);
        expect(ocrSeverityRank('high')).toBe(3);
        expect(ocrSeverityRank('medium')).toBe(2);
        expect(ocrSeverityRank('low')).toBe(1);
        expect(ocrSeverityRank('unknown')).toBe(0);
        expect(ocrSeverityRank(undefined)).toBe(0);
    });

    it('builds a category/severity badge matching OCR\'s own GitHub Action format', () => {
        expect(buildOcrCommentBadge({ category: 'security', severity: 'critical' })).toBe('[security · critical]');
        expect(buildOcrCommentBadge({ category: 'security' })).toBe('[security]');
        expect(buildOcrCommentBadge({ severity: 'critical' })).toBe('[critical]');
        expect(buildOcrCommentBadge({})).toBe('');
    });

    it('formats findings for a narrative summary prompt, grouped by file with badges and line ranges', () => {
        const formatted = formatOcrFindingsForSummary([
            { fileName: 'src/app.ts', startLine: 10, endLine: 10, comment: 'Null check missing.', category: 'bug', severity: 'high' },
            { fileName: 'src/app.ts', startLine: 20, endLine: 25, comment: 'Consider extracting this   block.', category: undefined, severity: undefined },
            { fileName: 'src/other.ts', startLine: 5, endLine: 5, comment: 'Style nit.', category: 'style', severity: 'low' }
        ]);

        expect(formatted).toBe(
            '### src/app.ts\n' +
            '- [bug · high] Line 10: Null check missing.\n' +
            '- Lines 20-25: Consider extracting this block.\n\n' +
            '### src/other.ts\n' +
            '- [style · low] Line 5: Style nit.'
        );
    });

    it('returns an empty string for formatOcrFindingsForSummary when there are no comments', () => {
        expect(formatOcrFindingsForSummary([])).toBe('');
    });

    it('truncates an oversized findings block rather than growing unbounded', () => {
        const hugeComments = Array.from({ length: 500 }, (_, i) => ({
            fileName: 'src/big.ts',
            startLine: i + 1,
            endLine: i + 1,
            comment: 'A fairly long finding description that repeats to pad out the total length considerably.'
        }));

        const formatted = formatOcrFindingsForSummary(hugeComments);

        expect(formatted.length).toBeLessThan(6200);
        expect(formatted).toContain('truncated');
        expect(formatted).toContain('500 total findings');
    });
});
