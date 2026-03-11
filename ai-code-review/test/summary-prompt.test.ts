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
});
