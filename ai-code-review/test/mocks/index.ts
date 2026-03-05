import { vi } from 'vitest';
import { TestConfig } from '../test-runner';

export class MockManager {
    static setupAPIMocks(config: TestConfig) {
        this.setupOpenAIMocks(config);
        this.setupAzureDevOpsMocks(config);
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

        vi.mock('openai', () => ({
            AzureOpenAI: vi.fn().mockImplementation(() => ({
                chat: {
                    completions: {
                        create: vi.fn().mockResolvedValue(mockResponse)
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

        vi.mock('node-fetch', () => {
            const fs = require('fs');
            const path = require('path');
            const FIXTURE_DIR = path.resolve(__dirname, 'fixtures');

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
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                    return { ok: true, json: vi.fn().mockResolvedValue({
                        id: Number(process.env.System_PullRequest_PullRequestId) || 1,
                        iteration: { id: 1 }
                    }) };
                }

                // Iterations list
                if (url.includes('/iterations') && url.indexOf('/changes') === -1) {
                    const fx = tryLoadFixture('iterations.json');
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }) };
                }

                // Iteration changes
                if (url.includes('/iterations') && url.includes('/changes')) {
                    const m = url.match(/iterations\/(\d+)\/changes/);
                    if (m) {
                        const id = m[1];
                        const fx = tryLoadFixture(`iteration-${id}-changes.json`);
                        if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                    }
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }) };
                }

                // Threads listing
                if (url.includes('/threads')) {
                    const fx = tryLoadFixture('threads.json');
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }) };
                }

                // Comments for specific thread
                const threadMatch = url.match(/threads\/(\d+)\/comments/);
                if (threadMatch) {
                    const tid = threadMatch[1];
                    const fx = tryLoadFixture(`comments-thread-${tid}.json`);
                    if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                    return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }) };
                }

                // Default fallback
                return { ok: true, json: vi.fn().mockResolvedValue({ id: 1, comments: [] }) };
            });

            return { default: mockFetch };
        });
    }

    static resetMocks() {
        vi.clearAllMocks();
        vi.resetModules();
    }
}
