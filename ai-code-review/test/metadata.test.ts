import { describe, expect, it, vi } from 'vitest';

// Ensure task-lib variables are available for PullRequest constructor.
import './mock-task-lib';
import { PullRequest } from '../pullrequest';

describe('PullRequest metadata helpers', () => {
    it('appends parseable ai-review metadata with normalized fields', () => {
        const pr = new PullRequest() as any;
        const content = pr.appendCommentMetadata(
            'Potential null dereference.',
            '/src/service.ts',
            42,
            42,
            7,
            {
                model: 'gpt-5-mini',
                extensionVersion: '4.0.0',
                kind: 'line'
            }
        );

        expect(content).toContain('<!-- ai-review:');

        const metadata = pr.extractCommentMetadata(content);
        expect(metadata).not.toBeNull();
        expect(metadata.bot).toBe('ai-review-bot');
        expect(metadata.file).toBe('src/service.ts');
        expect(metadata.range).toEqual([42, 42]);
        expect(metadata.iterationId).toBe(7);
        expect(metadata.model).toBe('gpt-5-mini');
        expect(metadata.kind).toBe('line');
        expect(typeof metadata.commentId).toBe('string');
        expect(metadata.commentId.length).toBe(12);
    });

    it('generates stable commentId for same content and different id for different content', () => {
        const pr = new PullRequest() as any;
        const one = pr.extractCommentMetadata(
            pr.appendCommentMetadata('Issue A', 'src/a.ts', 10, 10, 2, { kind: 'line' })
        );
        const two = pr.extractCommentMetadata(
            pr.appendCommentMetadata('Issue A', '/src/a.ts', 10, 10, 2, { kind: 'line' })
        );
        const three = pr.extractCommentMetadata(
            pr.appendCommentMetadata('Issue B', '/src/a.ts', 10, 10, 2, { kind: 'line' })
        );

        expect(one.commentId).toBe(two.commentId);
        expect(one.commentId).not.toBe(three.commentId);
    });

    it('replaces previous metadata trailer instead of appending duplicate markers', () => {
        const pr = new PullRequest() as any;
        const first = pr.appendCommentMetadata('Summary text', '', 1, 1, 1, {
            kind: 'summary'
        });
        const second = pr.appendCommentMetadata(first, '', 1, 1, 2, {
            kind: 'summary'
        });

        const markerCount = (second.match(/<!-- ai-review:/g) || []).length;
        expect(markerCount).toBe(1);
        const metadata = pr.extractCommentMetadata(second);
        expect(metadata.iterationId).toBe(2);
    });

    it('includes threadId for follow-up reply metadata', () => {
        const pr = new PullRequest() as any;
        const content = pr.appendCommentMetadata('Fixed now.', '', 1, 1, 5, {
            kind: 'followup-reply',
            threadId: 1234
        });

        const metadata = pr.extractCommentMetadata(content);
        expect(metadata.kind).toBe('followup-reply');
        expect(metadata.threadId).toBe(1234);
    });

    it('builds the metadata comment index once and reuses it across duplicate checks', async () => {
        const pr = new PullRequest() as any;
        const threadOneComment = pr.appendCommentMetadata('Issue A', 'src/a.ts', 10, 10, 2, { kind: 'line' });
        const threadTwoComment = pr.appendCommentMetadata('Issue B', 'src/b.ts', 20, 20, 2, { kind: 'line' });
        const threadOneMetadata = pr.extractCommentMetadata(threadOneComment);
        const threadTwoMetadata = pr.extractCommentMetadata(threadTwoComment);

        pr.GetThreads = vi.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]);
        pr.GetComments = vi
            .fn()
            .mockResolvedValueOnce({ value: [{ id: 101, content: threadOneComment }] })
            .mockResolvedValueOnce({ value: [{ id: 202, content: threadTwoComment }] });

        const first = await pr.findExistingCommentByMetadataId(threadOneMetadata.commentId);
        const second = await pr.findExistingCommentByMetadataId(threadTwoMetadata.commentId);

        expect(first).toEqual({ threadId: 1, commentId: 101 });
        expect(second).toEqual({ threadId: 2, commentId: 202 });
        expect(pr.GetThreads).toHaveBeenCalledTimes(1);
        expect(pr.GetComments).toHaveBeenCalledTimes(2);
    });
});
