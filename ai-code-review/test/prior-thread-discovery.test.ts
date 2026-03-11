import { describe, expect, it } from 'vitest';

import './mock-task-lib';
import { Main } from '../main';

describe('Prior AI thread discovery', () => {
    it('keeps AI file threads even when Azure DevOps iterationContext stays at 1/1', () => {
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

        const previousAiThreadsByFile = (Main as any).collectPriorAiThreadsByFile(threads, buildServiceName);

        expect(previousAiThreadsByFile.size).toBe(1);
        expect(previousAiThreadsByFile.get('notebooks/model_manager_api/utils.py')).toHaveLength(1);
        expect(previousAiThreadsByFile.get('notebooks/model_manager_api/utils.py')[0].id).toBe(8550);
    });
});
