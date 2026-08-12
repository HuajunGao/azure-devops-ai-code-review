import { describe, expect, it, vi } from 'vitest';

import './mock-task-lib';
import { Main } from '../main';

describe('Follow-up thread routing', () => {
    it('replies on the existing thread when a follow-up comment includes threadId', async () => {
        const replyToThread = vi.fn().mockResolvedValue(true);
        const addComment = vi.fn().mockResolvedValue({ ok: true, threadId: 999, commentId: 1 });

        (Main as any)._pullRequest = {
            ReplyToThread: replyToThread,
            AddComment: addComment
        };

        const eligibleThreads = [
            {
                id: 8523,
                comments: [
                    { id: 1, content: 'Original AI comment' }
                ]
            }
        ];

        await (Main as any).postFollowUpComment(
            'sam/model_manager_utilities/register_sam.py',
            eligibleThreads,
            {
                fileName: 'sam/model_manager_utilities/register_sam.py',
                startLine: 72,
                endLine: 75,
                comment: 'Preserve the original exception with raise ... from e.',
                threadId: 8523
            },
            'gpt-5-mini',
            '4.0.6'
        );

        expect(replyToThread).toHaveBeenCalledWith(
            8523,
            'Preserve the original exception with raise ... from e.',
            1,
            expect.objectContaining({
                model: 'gpt-5-mini',
                extensionVersion: '4.0.6',
                kind: 'followup-reply'
            })
        );
        expect(addComment).not.toHaveBeenCalled();
    });

    it('creates a new thread when a follow-up comment has no threadId', async () => {
        const replyToThread = vi.fn().mockResolvedValue(true);
        const addComment = vi.fn().mockResolvedValue({ ok: true, threadId: 999, commentId: 1 });

        (Main as any)._pullRequest = {
            ReplyToThread: replyToThread,
            AddComment: addComment
        };

        await (Main as any).postFollowUpComment(
            'sam/model_manager_utilities/register_sam.py',
            [],
            {
                fileName: 'sam/model_manager_utilities/register_sam.py',
                startLine: 80,
                endLine: 82,
                comment: 'This is a genuinely new issue.'
            },
            'gpt-5-mini',
            '4.0.6'
        );

        expect(addComment).toHaveBeenCalledWith(
            'sam/model_manager_utilities/register_sam.py',
            'This is a genuinely new issue.',
            80,
            82,
            expect.objectContaining({
                model: 'gpt-5-mini',
                extensionVersion: '4.0.6',
                kind: 'followup-new'
            })
        );
        expect(replyToThread).not.toHaveBeenCalled();
    });
});

describe('runFollowUpReviewForFile', () => {
    it('skips the LLM call and reports ranFollowUp=false when there are no prior threads', async () => {
        (Main as any)._pullRequest = { ReplyToThread: vi.fn(), ResolveThread: vi.fn(), AddComment: vi.fn() };
        const chatCompletion = { PerformFollowUpReview: vi.fn() };

        const result = await (Main as any).runFollowUpReviewForFile(
            'src/app.ts', [], new Set([10]), 'diff text', 'context', chatCompletion, 'gpt-5-mini', '5.0.0'
        );

        expect(result).toEqual({ ranFollowUp: false, promptTokens: 0, completionTokens: 0 });
        expect(chatCompletion.PerformFollowUpReview).not.toHaveBeenCalled();
    });

    it('skips threads whose line range does not touch the current diff', async () => {
        (Main as any)._pullRequest = { ReplyToThread: vi.fn(), ResolveThread: vi.fn(), AddComment: vi.fn() };
        const chatCompletion = { PerformFollowUpReview: vi.fn() };
        const prevThreads = [{
            id: 1,
            status: 1,
            threadContext: { rightFileStart: { line: 100 }, rightFileEnd: { line: 101 } },
            comments: []
        }];

        const result = await (Main as any).runFollowUpReviewForFile(
            'src/app.ts', prevThreads, new Set([10]), 'diff text', 'context', chatCompletion, 'gpt-5-mini', '5.0.0'
        );

        expect(result).toEqual({ ranFollowUp: false, promptTokens: 0, completionTokens: 0 });
        expect(chatCompletion.PerformFollowUpReview).not.toHaveBeenCalled();
    });

    it('acknowledges and resolves a thread the model reports as fixed', async () => {
        const replyToThread = vi.fn().mockResolvedValue(true);
        const resolveThread = vi.fn().mockResolvedValue(true);
        (Main as any)._pullRequest = { ReplyToThread: replyToThread, ResolveThread: resolveThread, AddComment: vi.fn() };

        const chatCompletion = {
            PerformFollowUpReview: vi.fn().mockResolvedValue({
                acknowledgements: [{ threadId: 42, message: 'Looks fixed now.' }],
                resolvedThreadIds: [42],
                unresolvedThreadIds: [],
                newComments: [],
                promptTokens: 120,
                completionTokens: 40
            })
        };

        const prevThreads = [{
            id: 42,
            status: 1,
            threadContext: { rightFileStart: { line: 9 }, rightFileEnd: { line: 11 } },
            comments: [{ id: 7, content: 'Original issue' }]
        }];

        const result = await (Main as any).runFollowUpReviewForFile(
            'src/app.ts', prevThreads, new Set([10]), 'diff text', 'context', chatCompletion, 'gpt-5-mini', '5.0.0'
        );

        expect(result).toEqual({ ranFollowUp: true, promptTokens: 120, completionTokens: 40 });
        expect(replyToThread).toHaveBeenCalledWith(42, 'Looks fixed now.', 7, expect.objectContaining({ kind: 'followup-reply' }));
        expect(resolveThread).toHaveBeenCalledWith(42, 2);
    });

    it('does not resolve a thread the model reports as still unresolved', async () => {
        const replyToThread = vi.fn().mockResolvedValue(true);
        const resolveThread = vi.fn().mockResolvedValue(true);
        (Main as any)._pullRequest = { ReplyToThread: replyToThread, ResolveThread: resolveThread, AddComment: vi.fn() };

        const chatCompletion = {
            PerformFollowUpReview: vi.fn().mockResolvedValue({
                acknowledgements: [],
                resolvedThreadIds: [],
                unresolvedThreadIds: [42],
                newComments: [],
                promptTokens: 90,
                completionTokens: 30
            })
        };

        const prevThreads = [{
            id: 42,
            status: 1,
            threadContext: { rightFileStart: { line: 9 }, rightFileEnd: { line: 11 } },
            comments: [{ id: 7, content: 'Original issue' }]
        }];

        const result = await (Main as any).runFollowUpReviewForFile(
            'src/app.ts', prevThreads, new Set([10]), 'diff text', 'context', chatCompletion, 'gpt-5-mini', '5.0.0'
        );

        expect(result).toEqual({ ranFollowUp: true, promptTokens: 90, completionTokens: 30 });
        expect(replyToThread).not.toHaveBeenCalled();
        expect(resolveThread).not.toHaveBeenCalled();
    });
});
