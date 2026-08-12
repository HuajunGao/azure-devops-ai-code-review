// Import the monkey-patch BEFORE any other imports to ensure it takes effect
import './mock-task-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestRunner } from './test-runner';

let runners: TestRunner[] = [];

describe('AI Code Review - Local Tests', () => {
    beforeEach(() => {
        // Reset all mocks before each test
        vi.clearAllMocks();
    });

    afterEach(() => {
        for (const runner of runners.splice(0)) {
            runner.dispose();
        }
    });

    describe('Basic Functionality', () => {
        it('should run basic review with mocked APIs', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runPreset('basic');

            expect(result.success).toBe(true);
            expect(result.error).toBeUndefined();
            expect(result.logs.join('\n')).toContain('Completed summary review');
        }, 30000);

        it('should handle first-time PR review', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runPreset('first-review');

            expect(result.success).toBe(true);
            expect(result.mode).toBe('first');
            expect(result.summaryPosted).toBe(true);
        }, 30000);

        it('should handle follow-up review', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runPreset('follow-up');

            expect(result.success).toBe(true);
            expect(result.mode).toBe('followup');
            expect(result.threadsProcessed).toBeGreaterThan(0);
        }, 30000);
    });

    describe('Error Handling', () => {
        it('should fail gracefully when OAuth token is missing', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                useRealADO: true,
                envOverrides: {
                    AZURE_DEVOPS_PAT: undefined
                }
            });

            expect(result.success).toBe(false);
            expect(result.error).toContain('OAuth Token');
        });

        it('should handle OpenAI API errors', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                mockOpenAIError: true,
                envOverrides: {
                    TEST_ITERATION_COUNT: '1'
                }
            });

            expect(result.success).toBe(false);
            expect(result.error).toContain('OpenAI');
        });
    });

    describe('Configuration Options', () => {
        it('should respect file extension filters', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                fileExtensions: '.ts,.js',
                expectedFilesReviewed: 2
            });

            expect(result.filesReviewed).toBe(2);
        });

        it('should exclude specified files', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                fileExcludes: 'test.js,config.ts'
            });

            expect(result.excludedFiles).toContain('test.js');
            expect(result.excludedFiles).toContain('config.ts');
        });

        it('should include repository context during review', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runPreset('large-diff');

            expect(result.logs.join('\n')).toContain('Loaded repository review context');
            expect(result.tokenUsage?.total ?? 0).toBeGreaterThan(0);
        });

        it('should route through the OCR review engine and still post Azure DevOps comments', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                envOverrides: {
                    TEST_REVIEW_ENGINE: 'ocr',
                    TEST_OCR_COMMAND: 'ocr',
                    TEST_ITERATION_COUNT: '1',
                    TEST_OCR_RESULT: JSON.stringify({
                        summary: 'OCR summary for the PR.',
                        comments: [
                            {
                                fileName: 'src/config.ts',
                                startLine: 1,
                                endLine: 1,
                                comment: 'OCR found a potential issue here.'
                            }
                        ],
                        filePriorities: []
                    })
                }
            });

            expect(result.success).toBe(true);
            expect(result.logs.join('\n')).toContain('OCR review engine selected');
            expect(result.logs.join('\n')).toContain('Completed summary review from OCR output');
        }, 30000);

        it('should use the legacy Azure OpenAI engine for a narrative summary when ocrSummaryEngine is azureOpenAI', async () => {
            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                envOverrides: {
                    TEST_REVIEW_ENGINE: 'ocr',
                    TEST_OCR_COMMAND: 'ocr',
                    TEST_OCR_SUMMARY_ENGINE: 'azureOpenAI',
                    TEST_ITERATION_COUNT: '1',
                    TEST_OCR_RESULT: JSON.stringify({
                        summary: 'OCR summary for the PR.',
                        comments: [
                            {
                                fileName: 'src/config.ts',
                                startLine: 1,
                                endLine: 1,
                                comment: 'OCR found a potential issue here.'
                            }
                        ],
                        filePriorities: []
                    })
                }
            });

            expect(result.success).toBe(true);
            expect(result.logs.join('\n')).toContain('OCR review engine selected');
            // The hybrid path should override OCR's own short summary with a narrative one from the legacy engine.
            expect(result.logs.join('\n')).toContain('Completed narrative summary via the Azure OpenAI hybrid path.');
            expect(result.logs.join('\n')).not.toContain('Completed summary review from OCR output.');
        }, 30000);
    });

    describe('Integration Tests', () => {
        it('should work with real OpenAI API when configured', async () => {
            // Skip if no real API credentials
            if (!process.env.AZURE_OPENAI_KEY || !process.env.AZURE_OPENAI_ENDPOINT) {
                console.log('⏭️ Skipping real OpenAI test - no credentials provided');
                return;
            }

            const runner = new TestRunner();
            runners.push(runner);

            const result = await runner.runWithConfig({
                useRealOpenAI: true,
                timeout: 60000 // Longer timeout for real API
            });

            expect(result.success).toBe(true);
            expect(result.tokenUsage?.prompt ?? 0).toBeGreaterThan(0);
            expect(result.tokenUsage?.completion ?? 0).toBeGreaterThan(0);
        }, 60000);
    });
});
