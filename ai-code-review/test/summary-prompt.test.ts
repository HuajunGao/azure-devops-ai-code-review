import { describe, expect, it } from 'vitest';

import { ChatCompletion } from '../chatCompletion';

describe('Summary prompt shaping', () => {
    it('uses compact summary instructions when line-by-line review is enabled', () => {
        const chat = new ChatCompletion(
            {} as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            3,
            true
        ) as any;

        expect(chat.summarySystemPrompt).toContain('keep the narrative summary compact and non-duplicative');
        expect(chat.summarySystemPrompt).toContain('Populate filePriorities');
        expect(chat.summarySystemPrompt).toContain('"filePriorities"');
        expect(chat.summarySystemPrompt).toContain('Never return plain strings inside filePriorities');
    });

    it('does not force compact summary instructions when line-by-line review is disabled', () => {
        const chat = new ChatCompletion(
            {} as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            false
        ) as any;

        expect(chat.summarySystemPrompt).toContain('Provide a fuller review summary');
        expect(chat.summarySystemPrompt).not.toContain('keep the narrative summary compact and non-duplicative');
    });

    it('returns humanSummary separately from filePriorities', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: JSON.stringify({
                        humanSummary: 'Short summary only.',
                        filePriorities: [
                            { fileName: 'src/foo.ts', priority: 'HIGH', notes: 'Critical issue' }
                        ]
                    })
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            2,
            true
        );

        const result = await chat.GenerateSummary('diff', 'file.ts');

        expect(result.summary).toBe('Short summary only.');
        expect(result.filePriorities).toEqual([
            { fileName: 'src/foo.ts', priority: 'HIGH', notes: 'Critical issue' }
        ]);
    });

    it('uses a safe plain-text fallback when structured summary validation fails', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: JSON.stringify({
                        filePriorities: [{ fileName: 'src/foo.ts', priority: 'HIGH' }]
                    })
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            2,
            true
        );

        const result = await chat.GenerateSummary('diff', 'file.ts');

        expect(result.summary).toBe('Review completed, but the summary could not be formatted safely.');
        expect(result.filePriorities).toEqual([]);
    });

    it('adjusts incremental summary prompt when line-by-line review is disabled', async () => {
        let capturedSystemPrompt = '';
        const create = async (request: any) => {
            capturedSystemPrompt = request.messages[0].content;
            return {
                choices: [{
                    message: {
                        content: JSON.stringify({
                            humanSummary: 'Incremental summary.',
                            filePriorities: []
                        })
                    }
                }],
                usage: { prompt_tokens: 10, completion_tokens: 20 }
            };
        };

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            false
        );

        await chat.GenerateIncrementalSummary('diff', 'previous');

        expect(capturedSystemPrompt).toContain('Because detailed line-by-line review is disabled');
        expect(capturedSystemPrompt).not.toContain('Because detailed line-by-line review is enabled');
    });

    it('keeps a valid incremental humanSummary even when filePriorities are malformed', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: JSON.stringify({
                        humanSummary: 'Incremental summary stays usable.',
                        filePriorities: [
                            'notebooks/model_manager_api/utils.py',
                            'sam/model_manager_utilities/register_sam.py HIGH'
                        ]
                    })
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            true
        );

        const result = await chat.GenerateIncrementalSummary('diff', 'previous');

        expect(result.summary).toBe('Incremental summary stays usable.');
        expect(result.filePriorities).toEqual([
            {
                fileName: 'sam/model_manager_utilities/register_sam.py',
                priority: 'HIGH'
            }
        ]);
    });

    it('repairs a malformed summary payload once when humanSummary is missing but recoverable', async () => {
        const create = async (_request: any) => {
            if (!(create as any).count) {
                (create as any).count = 1;
                return {
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                summary: 'Recovered via repair.',
                                filePriorities: ['src/foo.ts HIGH']
                            })
                        }
                    }],
                    usage: { prompt_tokens: 10, completion_tokens: 20 }
                };
            }

            return {
                choices: [{
                    message: {
                        content: JSON.stringify({
                            humanSummary: 'Recovered via repair.',
                            filePriorities: [{ fileName: 'src/foo.ts', priority: 'HIGH' }]
                        })
                    }
                }],
                usage: { prompt_tokens: 5, completion_tokens: 5 }
            };
        };

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            true
        );

        const result = await chat.GenerateIncrementalSummary('diff', 'previous');

        expect(result.summary).toBe('Recovered via repair.');
        expect(result.filePriorities).toEqual([{ fileName: 'src/foo.ts', priority: 'HIGH' }]);
    });

    it('falls back to legacy line parsing when structured output is absent', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: 'Line 42: Legacy comment format'
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            true
        );

        const result = await chat.PerformLineByLineReview('diff', 'file.ts');

        expect(result.comments).toEqual([
            {
                fileName: 'file.ts',
                startLine: 42,
                endLine: 42,
                comment: 'Legacy comment format'
            }
        ]);
    });

    it('limits line-by-line review output to the top two comments in model order', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: JSON.stringify({
                        comments: [
                            { startLine: 50, endLine: 50, comment: 'Highest priority' },
                            { startLine: 10, endLine: 10, comment: 'Second priority' },
                            { startLine: 20, endLine: 20, comment: 'Should be dropped' }
                        ]
                    })
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            true
        );

        const result = await chat.PerformLineByLineReview('diff', 'file.ts');

        expect(result.comments).toEqual([
            { fileName: 'file.ts', startLine: 50, endLine: 50, comment: 'Highest priority' },
            { fileName: 'file.ts', startLine: 10, endLine: 10, comment: 'Second priority' }
        ]);
    });

    it('limits follow-up new comments to one concise item', async () => {
        const create = async () => ({
            choices: [{
                message: {
                    content: JSON.stringify({
                        acknowledgements: [],
                        resolvedThreadIds: [],
                        unresolvedThreadIds: [1],
                        newComments: [
                            {
                                fileName: 'file.ts',
                                startLine: 10,
                                endLine: 12,
                                comment: 'Important follow-up comment'
                            },
                            {
                                fileName: 'file.ts',
                                startLine: 20,
                                endLine: 22,
                                comment: 'Should be dropped'
                            }
                        ]
                    })
                }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });

        const chat = new ChatCompletion(
            {
                chat: {
                    completions: {
                        create
                    }
                }
            } as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            true
        );

        const result = await chat.PerformFollowUpReview([], 'diff', 'file.ts');

        expect(result.newComments).toEqual([
            {
                fileName: 'file.ts',
                startLine: 10,
                endLine: 12,
                comment: 'Important follow-up comment',
                threadId: undefined
            }
        ]);
    });
});
