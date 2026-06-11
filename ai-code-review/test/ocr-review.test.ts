import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { normalizeOcrReviewOutput, OcrReviewAdapter } from '../ocrReview';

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
});
