import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

import './mock-task-lib';
import { Main } from '../main';
import { PullRequest } from '../pullrequest';
import { OcrReviewAdapter } from '../ocrReview';

const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'AI Review Test',
    GIT_AUTHOR_EMAIL: 'ai-review-test@example.com',
    GIT_COMMITTER_NAME: 'AI Review Test',
    GIT_COMMITTER_EMAIL: 'ai-review-test@example.com'
};

function runGit(cwd: string, args: string[]) {
    execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'ignore'], env: GIT_ENV });
}

function headCommit(cwd: string): string {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, env: GIT_ENV }).toString().trim();
}

const BUILD_SERVICE_NAME = 'DataScienceSolutions Build Service (scalenegroup)';

describe('FOLLOW-UP acceptance policy (incremental OCR diff + severity floor)', () => {
    let repoPath: string | undefined;

    afterEach(() => {
        vi.restoreAllMocks();
        if (repoPath) {
            fs.rmSync(repoPath, { recursive: true, force: true });
            repoPath = undefined;
        }
        delete process.env['TEST_SOURCE_REPO_PATH'];
        delete process.env['AZURE_DEVOPS_PAT'];
        delete process.env['TEST_REVIEW_ENGINE'];
        delete process.env['TEST_OCR_SUMMARY_ENGINE'];
        delete process.env['System.TeamFoundationCollectionUri'];
        delete process.env['System.TeamProject'];
    });

    // Reproduces the PR-2012 scenario: a file already has prior (now-resolved) AI feedback from
    // iteration 1, and iteration 2 pushes a further fix. Without the incremental-diff scoping and
    // acceptance-threshold changes, OCR re-reads the whole file's diff against main every push and
    // can surface fresh below-threshold findings on code the latest push never touched.
    it('reviews only the diff since the previous iteration and drops below-threshold findings on a file with prior AI feedback', async () => {
        repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-followup-'));
        runGit(repoPath, ['init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repoPath, 'app.ts'), 'export const value = 1;\n');
        runGit(repoPath, ['add', '.']);
        runGit(repoPath, ['commit', '-q', '-m', 'base']);
        runGit(repoPath, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
        runGit(repoPath, ['checkout', '-q', '-b', 'feature']);

        fs.writeFileSync(path.join(repoPath, 'app.ts'), 'export const value = 2;\n');
        runGit(repoPath, ['add', '.']);
        runGit(repoPath, ['commit', '-q', '-m', 'iteration 1: address prior review']);
        const previousIterationCommit = headCommit(repoPath);

        fs.writeFileSync(path.join(repoPath, 'app.ts'), 'export const value = 3;\n');
        runGit(repoPath, ['add', '.']);
        runGit(repoPath, ['commit', '-q', '-m', 'iteration 2: latest push']);

        process.env['TEST_SOURCE_REPO_PATH'] = repoPath;
        process.env['AZURE_DEVOPS_PAT'] = 'test-pat';
        process.env['TEST_REVIEW_ENGINE'] = 'ocr';
        process.env['TEST_OCR_SUMMARY_ENGINE'] = 'ocr'; // plain OCR summary -- no legacy/Azure OpenAI creds needed
        process.env['System.TeamFoundationCollectionUri'] = 'https://dev.azure.com/scalenegroup/';
        process.env['System.TeamProject'] = 'DataScienceSolutions';

        vi.spyOn(PullRequest.prototype, 'getIterations').mockResolvedValue({
            value: [
                { id: 1, sourceRefCommit: { commitId: previousIterationCommit } },
                { id: 2, sourceRefCommit: { commitId: headCommit(repoPath) } }
            ]
        } as any);
        vi.spyOn(PullRequest.prototype, 'getIterationChanges').mockResolvedValue({
            changeEntries: [{ changeType: 'edit', item: { path: '/app.ts' } }]
        } as any);
        vi.spyOn(PullRequest.prototype, 'GetThreads').mockResolvedValue([
            {
                id: 500,
                status: 2, // Fixed -- the originally flagged risk is presumed adequately addressed
                threadContext: { filePath: '/app.ts', rightFileStart: { line: 1 }, rightFileEnd: { line: 2 } },
                comments: [
                    {
                        id: 1,
                        author: { displayName: BUILD_SERVICE_NAME },
                        content: `[bug · medium]\nOriginal flagged risk.\n\n<!-- ai-review:{"bot":"ai-review-bot","version":"5.1.4","file":"app.ts","range":[1,1],"commentId":"orig123","iterationId":1,"model":"OCR","kind":"line"} -->`
                    }
                ]
            }
        ] as any);
        const addCommentSpy = vi.spyOn(PullRequest.prototype, 'AddComment').mockResolvedValue({ ok: true, threadId: 1, commentId: 1 });

        const reviewSpy = vi.spyOn(OcrReviewAdapter.prototype, 'review').mockResolvedValue({
            summary: 'NO_COMMENT',
            comments: [
                { fileName: 'app.ts', startLine: 1, endLine: 1, comment: 'Minor nit found while re-scanning.', severity: 'medium' },
                { fileName: 'app.ts', startLine: 1, endLine: 1, comment: 'Independently material issue introduced by this push.', severity: 'high' }
            ],
            filePriorities: [],
            rawOutput: '',
            warnings: []
        } as any);

        await Main.Main();

        // The base ref passed to OCR must be the previous iteration's tip, not origin/main --
        // otherwise OCR re-reviews the whole cumulative PR diff on every push.
        expect(reviewSpy).toHaveBeenCalledTimes(1);
        expect(reviewSpy.mock.calls[0][0]).toBe(previousIterationCommit);

        // Only the high-severity finding should be posted; the medium one is dropped because
        // app.ts already had prior AI feedback that the dedup pass no longer considers active.
        const lineComments = addCommentSpy.mock.calls.filter(call => call[0] === 'app.ts');
        expect(lineComments).toHaveLength(1);
        expect(lineComments[0][1]).toContain('Independently material issue');
    });

    it('falls back to a full-PR diff when the previous iteration commit is not resolvable locally', async () => {
        repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-followup-fallback-'));
        runGit(repoPath, ['init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repoPath, 'app.ts'), 'export const value = 1;\n');
        runGit(repoPath, ['add', '.']);
        runGit(repoPath, ['commit', '-q', '-m', 'base']);
        runGit(repoPath, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
        runGit(repoPath, ['checkout', '-q', '-b', 'feature']);
        fs.writeFileSync(path.join(repoPath, 'app.ts'), 'export const value = 2;\n');
        runGit(repoPath, ['add', '.']);
        runGit(repoPath, ['commit', '-q', '-m', 'latest push']);

        process.env['TEST_SOURCE_REPO_PATH'] = repoPath;
        process.env['AZURE_DEVOPS_PAT'] = 'test-pat';
        process.env['TEST_REVIEW_ENGINE'] = 'ocr';
        process.env['TEST_OCR_SUMMARY_ENGINE'] = 'ocr';
        process.env['System.TeamFoundationCollectionUri'] = 'https://dev.azure.com/scalenegroup/';
        process.env['System.TeamProject'] = 'DataScienceSolutions';

        vi.spyOn(PullRequest.prototype, 'getIterations').mockResolvedValue({
            value: [
                { id: 1, sourceRefCommit: { commitId: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } }, // never fetched locally
                { id: 2, sourceRefCommit: { commitId: headCommit(repoPath) } }
            ]
        } as any);
        vi.spyOn(PullRequest.prototype, 'getIterationChanges').mockResolvedValue({
            changeEntries: [{ changeType: 'edit', item: { path: '/app.ts' } }]
        } as any);
        vi.spyOn(PullRequest.prototype, 'GetThreads').mockResolvedValue([] as any);
        vi.spyOn(PullRequest.prototype, 'AddComment').mockResolvedValue({ ok: true, threadId: 1, commentId: 1 });

        const reviewSpy = vi.spyOn(OcrReviewAdapter.prototype, 'review').mockResolvedValue({
            summary: 'NO_COMMENT',
            comments: [],
            filePriorities: [],
            rawOutput: '',
            warnings: []
        } as any);

        await Main.Main();

        expect(reviewSpy).toHaveBeenCalledTimes(1);
        expect(reviewSpy.mock.calls[0][0]).toBe('origin/main');
    });
});
