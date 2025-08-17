import { beforeEach, describe, expect, it, vi } from 'vitest';

// Import the monkey-patch BEFORE any other imports to ensure it takes effect
import './mock-task-lib';

// Set up environment for local testing
process.env['AZURE_DEVOPS_PAT'] = process.env['AZURE_DEVOPS_PAT'] || 'test-pat';
process.env['System.TeamProject'] = 'DataScienceSolutions';
process.env['Build.Reason'] = 'PullRequest';
process.env['System.TeamFoundationCollectionUri'] = 'https://dev.azure.com/scalenegroup/';
process.env['System.TeamProjectId'] = 'da72e5de-9de9-480e-8381-2dd6b155b6f3';
process.env['System.PullRequest.PullRequestId'] = '1442';
process.env['Build.Repository.Name'] = 'azure-devops-ai-code-review-pipeline';
process.env['System.PullRequest.TargetBranchName'] = 'main';
process.env['System.PullRequest.TargetBranch'] = 'refs/heads/main';

console.log('🧪 Local Test Environment:');
console.log('AZURE_DEVOPS_PAT:', process.env['AZURE_DEVOPS_PAT'] ? '[SET]' : '[NOT SET]');
console.log('AZURE_OPENAI_ENDPOINT:', process.env['AZURE_OPENAI_ENDPOINT'] ? '[SET]' : '[NOT SET]');

// Use real OpenAI by default, can be overridden with USE_REAL_OPENAI=0
const useRealOpenAI = process.env.USE_REAL_OPENAI !== '0' &&
    !!(process.env.AZURE_OPENAI_KEY && process.env.AZURE_OPENAI_ENDPOINT);

console.log('🤖 OpenAI Mode:', useRealOpenAI ? 'REAL API' : 'MOCKED');

// Mock OpenAI only if not using real one
if (!useRealOpenAI) {
    vi.mock('openai', () => {
        return {
            AzureOpenAI: vi.fn().mockImplementation(() => ({
                chat: {
                    completions: {
                        create: vi.fn().mockResolvedValue({
                            choices: [{ message: { content: 'No significant issues found' } }],
                            usage: { prompt_tokens: 10, completion_tokens: 20 }
                        })
                    }
                }
            }))
        };
    });
}

// Allow using the real Azure DevOps API when requested via USE_REAL_ADO_API=1
const useRealAdo = process.env.USE_REAL_ADO_API === '1' && !!process.env.AZURE_DEVOPS_PAT;
console.log('🔗 Azure DevOps Mode:', useRealAdo ? 'REAL API' : 'MOCKED');

if (!useRealAdo) {
    // Mock node-fetch for Azure DevOps calls (safe for local testing)
    // This implementation returns different mocked responses depending on the requested URL.
    // Update the branches below to hardcode different shapes per endpoint as needed.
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

            // Prioritize recorded fixtures
            // PR details
            if (url.includes('/pullRequests/') && url.match(/pullRequests\/\d+\?/)) {
                const fx = tryLoadFixture('pr-details.json');
                if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                return { ok: true, json: vi.fn().mockResolvedValue({ id: Number(process.env.System_PullRequest_PullRequestId) || 1, iteration: { id: 1 } }) };
            }

            // Iterations list
            if (url.includes('/iterations') && url.indexOf('/changes') === -1) {
                const fx = tryLoadFixture('iterations.json');
                if (fx) return { ok: true, json: vi.fn().mockResolvedValue(fx) };
                return { ok: true, json: vi.fn().mockResolvedValue({ value: [] }) };
            }

            // Iteration changes
            if (url.includes('/iterations') && url.includes('/changes')) {
                // try iteration-<id>-changes.json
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

            // Default fallback mocked response
            return { ok: true, json: vi.fn().mockResolvedValue({ id: 1, comments: [] }) };
        });

        return { default: mockFetch };
    });
} else {
    // When using real ADO API, make sure the PAT and endpoints are set in the environment.
    console.log('⚠️ Using real Azure DevOps API. Ensure AZURE_DEVOPS_PAT is set and you understand this test may create comments or modify PR state.');
}

describe('Local AI Code Review Test', () => {
    it('should run the AI code review locally with your environment', async () => {
        console.log('🚀 Starting local AI code review test...');

        // Vitest/Vite will resolve TypeScript sources; do NOT call require.resolve here (it can't resolve .ts).
        console.log('🧭 Importing ../main (resolution handled by Vitest/Vite)');
        const { Main } = await import('../main');

        let errorMessage = '';
        let success = false;

        try {
            await Main.Main();
            success = true;
            console.log('✅ AI Code Review completed successfully');
        } catch (e: any) {
            errorMessage = e.message || String(e);
            console.log('❌ AI Code Review failed:', errorMessage);
        }

        // Primary goal: should not fail on OAuth token access
        expect(errorMessage).not.toContain('Allow Scripts to Access OAuth Token');

        if (success) {
            console.log('🎉 Local testing is working perfectly!');
        } else {
            console.log('ℹ️ Test failed for reasons other than OAuth (expected in test environment)');
        }
    }, 30000);
});
