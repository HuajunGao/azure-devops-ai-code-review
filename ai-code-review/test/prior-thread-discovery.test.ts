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
});
