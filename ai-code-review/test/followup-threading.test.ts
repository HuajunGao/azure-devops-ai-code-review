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
