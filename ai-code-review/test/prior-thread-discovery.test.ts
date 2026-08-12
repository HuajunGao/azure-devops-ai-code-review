import { describe, expect, it } from 'vitest';

import './mock-task-lib';
import { Main } from '../main';

describe('Prior AI thread discovery', () => {
    it('keeps earlier-iteration AI file threads even when Azure DevOps iterationContext stays at 1/1', () => {
        const buildServiceName = 'DataScienceSolutions Build Service (scalenegroup)';
        const threads = [
            {
                id: 8550,
                pullRequestThreadContext: {
                    iterationContext: {
                        firstComparingIteration: 1,
                        secondComparingIteration: 1
                    }
                },
                threadContext: {
                    filePath: '/notebooks/model_manager_api/utils.py'
                },
                comments: [
                    {
                        id: 1,
                        author: { displayName: buildServiceName },
                        content: `Using startswith(...) for access control is unsafe.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":"notebooks/model_manager_api/utils.py","range":[196,196],"commentId":"abc123def456","iterationId":1,"model":"gpt-5-mini","kind":"line"} -->`
                    }
                ]
            },
            {
                id: 8558,
                pullRequestThreadContext: {
                    iterationContext: {
                        firstComparingIteration: 1,
                        secondComparingIteration: 1
                    }
                },
                threadContext: {
                    filePath: '/notebooks/model_manager_api/utils.py'
                },
                comments: [
                    {
                        id: 1,
                        author: { displayName: buildServiceName },
                        content: `Current-iteration AI thread that should not be reused as prior context.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":"notebooks/model_manager_api/utils.py","range":[210,210],"commentId":"fff123def456","iterationId":3,"model":"gpt-5-mini","kind":"line"} -->`
                    }
                ]
            },
            {
                id: 9999,
                threadContext: {
                    filePath: '/notebooks/model_manager_api/utils.py'
                },
                comments: [
                    {
                        id: 1,
                        author: { displayName: 'Kevin Gao' },
                        content: 'Human-only thread'
                    }
                ]
            }
        ];

        const previousAiThreadsByFile = (Main as any).collectPriorAiThreadsByFile(threads, buildServiceName, 3);

        expect(previousAiThreadsByFile.size).toBe(1);
        expect(previousAiThreadsByFile.get('notebooks/model_manager_api/utils.py')).toHaveLength(1);
        expect(previousAiThreadsByFile.get('notebooks/model_manager_api/utils.py')[0].id).toBe(8550);
    });

    it('selects the latest earlier summary by metadata instead of API order', () => {
        const buildServiceName = 'DataScienceSolutions Build Service (scalenegroup)';
        const threads = [
            {
                id: 1,
                comments: [
                    {
                        id: 1,
                        author: { displayName: buildServiceName },
                        content: `Current iteration summary.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":null,"range":[1,1],"commentId":"sum-current","iterationId":3,"model":"gpt-5-mini","kind":"summary"} -->`
                    }
                ]
            },
            {
                id: 2,
                comments: [
                    {
                        id: 1,
                        author: { displayName: buildServiceName },
                        content: `Previous summary to reuse.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":null,"range":[1,1],"commentId":"sum-prev","iterationId":2,"model":"gpt-5-mini","kind":"summary"} -->`
                    }
                ]
            }
        ];

        const previousSummary = (Main as any).selectPreviousSummaryContent(threads, buildServiceName, 3);

        expect(previousSummary).toContain('Previous summary to reuse.');
    });

    it('treats string status values from Azure DevOps correctly', () => {
        expect((Main as any).isThreadActive({ status: 'active' })).toBe(true);
        expect((Main as any).isThreadActive({ status: 'fixed' })).toBe(false);
        expect((Main as any).isThreadActive({ status: 1 })).toBe(true);
        expect((Main as any).isThreadActive({ status: 2 })).toBe(false);
    });

    it('finds the most recent bot summary comment across iterations for sticky updates', () => {
        const buildServiceName = 'DataScienceSolutions Build Service (scalenegroup)';
        const threads = [
            {
                id: 1,
                comments: [
                    {
                        id: 10,
                        author: { displayName: buildServiceName },
                        content: `Older summary.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":null,"range":[1,1],"commentId":"sum-old","iterationId":1,"model":"gpt-5-mini","kind":"summary"} -->`
                    }
                ]
            },
            {
                id: 2,
                comments: [
                    {
                        id: 20,
                        author: { displayName: buildServiceName },
                        content: `Newer summary.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":null,"range":[1,1],"commentId":"sum-new","iterationId":2,"model":"gpt-5-mini","kind":"summary"} -->`
                    }
                ]
            },
            {
                id: 3,
                threadContext: { filePath: '/src/app.ts' },
                comments: [
                    {
                        id: 30,
                        author: { displayName: buildServiceName },
                        content: `Line comment, not a summary.

<!-- ai-review:{"bot":"ai-review-bot","version":"4.0.7","file":"src/app.ts","range":[1,1],"commentId":"line-1","iterationId":2,"model":"gpt-5-mini","kind":"line"} -->`
                    }
                ]
            }
        ];

        const result = (Main as any).findLatestSummaryComment(threads, buildServiceName);

        expect(result).toEqual({ threadId: 2, commentId: 20 });
    });

    it('returns null for findLatestSummaryComment when no bot summary comment exists', () => {
        const result = (Main as any).findLatestSummaryComment([], 'Build Service');
        expect(result).toBeNull();
    });

    it('collects active bot line-comment ranges per file, skipping resolved threads and non-bot authors', () => {
        const buildServiceName = 'DataScienceSolutions Build Service (scalenegroup)';
        const threads = [
            {
                id: 1,
                status: 1,
                threadContext: {
                    filePath: '/src/app.ts',
                    rightFileStart: { line: 10 },
                    rightFileEnd: { line: 13 } // stored as endLine + 1 by AddComment
                },
                comments: [{ id: 1, author: { displayName: buildServiceName }, content: 'active bot comment' }]
            },
            {
                id: 2,
                status: 2, // resolved/fixed - must be excluded
                threadContext: {
                    filePath: '/src/app.ts',
                    rightFileStart: { line: 40 },
                    rightFileEnd: { line: 41 }
                },
                comments: [{ id: 1, author: { displayName: buildServiceName }, content: 'resolved bot comment' }]
            },
            {
                id: 3,
                status: 1,
                threadContext: {
                    filePath: '/src/app.ts',
                    rightFileStart: { line: 80 },
                    rightFileEnd: { line: 81 }
                },
                comments: [{ id: 1, author: { displayName: 'Kevin Gao' }, content: 'human comment, not bot' }]
            }
        ];

        const rangesByFile = (Main as any).collectActiveLineCommentRangesByFile(threads, buildServiceName);

        expect(rangesByFile.size).toBe(1);
        expect(rangesByFile.get('src/app.ts')).toEqual([{ startLine: 10, endLine: 12 }]);
    });

    it('detects overlapping line ranges with padding and ignores non-overlapping ones', () => {
        const ranges = [{ startLine: 10, endLine: 12 }];

        expect((Main as any).overlapsExistingRange(11, 11, ranges)).toBe(true);
        expect((Main as any).overlapsExistingRange(13, 13, ranges)).toBe(true); // within default padding of 1
        expect((Main as any).overlapsExistingRange(20, 25, ranges)).toBe(false);
    });

    it('hasChangedLineInRange matches a changed line within padding and rejects lines outside it', () => {
        const changedLines = new Set([50]);

        expect((Main as any).hasChangedLineInRange(48, 48, changedLines, 2)).toBe(true);
        expect((Main as any).hasChangedLineInRange(53, 53, changedLines, 2)).toBe(false);
        expect((Main as any).hasChangedLineInRange(10, 10, new Set(), 2)).toBe(false);
    });
});
