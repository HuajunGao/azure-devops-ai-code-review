import { afterEach, describe, expect, it, vi } from 'vitest';

import './mock-task-lib';
import tl = require('azure-pipelines-task-lib/task');
import { Main } from '../main';
import { PullRequest } from '../pullrequest';
import { Repository } from '../repository';

describe('Follow-up with no changed paths', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('skips review instead of re-reviewing the full PR when iteration compare yields no usable changed paths', async () => {
        const setResultSpy = vi.spyOn(tl, 'setResult').mockImplementation(() => { });
        const getChangedFilesSpy = vi.spyOn(Repository.prototype, 'GetChangedFiles').mockResolvedValue(['src/a.ts']);
        vi.spyOn(PullRequest.prototype, 'getIterations').mockResolvedValue({
            value: [{ id: 68 }, { id: 69 }]
        } as any);
        vi.spyOn(PullRequest.prototype, 'getIterationChanges').mockResolvedValue({
            changeEntries: [
                { changeType: 'delete', item: { path: null } },
                { changeType: 'delete', item: { path: null } }
            ]
        } as any);
        const getThreadsSpy = vi.spyOn(PullRequest.prototype, 'GetThreads').mockResolvedValue([]);

        await Main.Main();

        expect(getChangedFilesSpy).toHaveBeenCalledTimes(1);
        expect(getThreadsSpy).not.toHaveBeenCalled();
        expect(setResultSpy).toHaveBeenCalledWith(tl.TaskResult.Skipped, 'No files found to review.');
    });
});
