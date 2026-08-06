import { vi } from 'vitest';
import { TestConfig } from '../test-runner';

export class MockManager {
    static setupAPIMocks(config: TestConfig) {
        this.setupOpenAIMocks(config);
        this.setupAzureDevOpsMocks(config);
        this.setupOcrMocks(config);
    }

    private static setupOpenAIMocks(config: TestConfig) {
        if (config.useRealOpenAI) {
            // Don't mock if using real API
            return;
        }

        const mockResponse = config.mockOpenAIError
            ? { error: 'OpenAI API Error' }
            : {
                choices: [{ message: { content: 'No significant issues found' } }],
                usage: { prompt_tokens: 100, completion_tokens: 50 }
            };

        vi.doMock('openai', () => ({
            AzureOpenAI: vi.fn().mockImplementation(() => ({
                chat: {
                    completions: {
                        create: vi.fn().mockImplementation(async () => {
                            if (config.mockOpenAIError) {
                                throw new Error('OpenAI API Error');
                            }

                            return mockResponse;
                        })
                    }
                }
            }))
        }));
    }

    private static setupAzureDevOpsMocks(config: TestConfig) {
        if (config.useRealADO) {
            // Don't mock if using real API
            return;
        }

        vi.doMock('node-fetch', () => {
            const fs = require('fs');
            const path = require('path');
            const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixtures');

            const tryLoadFixture = (name: string) => {
                const p = path.join(FIXTURE_DIR, name);
                if (fs.existsSync(p)) {
                    try {
                        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
                        return data;
                    } catch (e) {
                        // ignore parse errors
                    }
                }
                return null;
            };

            const mockFetch = vi.fn(async (input: any, init?: any) => {
                const url = typeof input === 'string' ? input : (input && input.url) || '';

                // PR details
                if (url.includes('/pullRequests/') && url.match(/pullRequests\/\d+\?/)) {
                    const fx = tryLoadFixture('pr-details.json');
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx), text: vi.fn().mockResolvedValue(JSON.stringify(fx)) };
                    return { ok: true, json: vi.fn().mockResolvedValue({
                        id: Number(process.env.System_PullRequest_PullRequestId) || 1,
                        iteration: { id: 1 }
                    }), text: vi.fn().mockResolvedValue('{}') };
                }

                // Iterations list
                if (url.includes('/iterations') && url.indexOf('/changes') === -1) {
                    if (process.env['TEST_ITERATION_COUNT'] === '1') {
                        return {
                            ok: true,
                            json: vi.fn().mockResolvedValue({ value: [{ id: 1, changes: [] }] }),
                            text: vi.fn().mockResolvedValue('{"value":[{"id":1,"changes":[]}]}')
                        };
                    }

                    const fx = tryLoadFixture('iterations.json');
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx), text: vi.fn().mockResolvedValue(JSON.stringify(fx)) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }), text: vi.fn().mockResolvedValue('{"value":[]}') };
                }

                // Iteration changes
                if (url.includes('/iterations') && url.includes('/changes')) {
                    const m = url.match(/iterations\/(\d+)\/changes/);
                    if (m) {
                        const id = m[1];
                        const fx = tryLoadFixture(`iteration-${id}-changes.json`);
                        if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx), text: vi.fn().mockResolvedValue(JSON.stringify(fx)) };
                    }
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }), text: vi.fn().mockResolvedValue('{"value":[]}') };
                }

                // Comments for specific thread
                const threadMatch = url.match(/threads\/(\d+)\/comments/);
                if (threadMatch) {
                    const tid = threadMatch[1];
                    const fx = tryLoadFixture(`comments-thread-${tid}.json`);
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx), text: vi.fn().mockResolvedValue(JSON.stringify(fx)) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }), text: vi.fn().mockResolvedValue('{"value":[]}') };
                }

                // Threads listing / creation
                if (url.includes('/threads')) {
                    if (init?.method === 'POST') {
                        return {
                            ok: true,
                            json: vi.fn().mockResolvedValue({ id: 999, comments: [{ id: 1000 }] }),
                            text: vi.fn().mockResolvedValue('{"id":999,"comments":[{"id":1000}]}')
                        };
                    }

                    const fx = tryLoadFixture('threads.json');
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx), text: vi.fn().mockResolvedValue(JSON.stringify(fx)) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }), text: vi.fn().mockResolvedValue('{"value":[]}') };
                }

                // Default fallback
                return { ok: true, json: vi.fn().mockResolvedValue({ id: 1, comments: [] }), text: vi.fn().mockResolvedValue('{"id":1,"comments":[]}') };
            });

            return { default: mockFetch };
        });
    }

    private static setupOcrMocks(config: TestConfig) {
        if ((process.env['TEST_REVIEW_ENGINE'] || 'azureOpenAI').toLowerCase() !== 'ocr') {
            return;
        }

        const ocrResult = process.env['TEST_OCR_RESULT'] || JSON.stringify({
            summary: 'OCR review completed.',
            comments: [
                {
                    fileName: 'src/config.ts',
                    startLine: 1,
                    endLine: 1,
                    comment: 'OCR detected a review finding in the demo file.'
                }
            ],
            filePriorities: []
        });

        vi.doMock('../../ocrReview', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../../ocrReview')>();
            return {
                ...actual,
                OcrReviewAdapter: vi.fn().mockImplementation(() => ({
                    review: vi.fn().mockResolvedValue(JSON.parse(ocrResult))
                }))
            };
        });
    }

    static resetMocks() {
        vi.clearAllMocks();
        vi.resetModules();
        vi.unmock('openai');
        vi.unmock('node-fetch');
        vi.unmock('../../ocrReview');
    }
}
