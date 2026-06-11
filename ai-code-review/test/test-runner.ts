import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { testConfigs } from './config';
import { MockManager } from './mocks';

export interface TestResult {
    success: boolean;
    error?: string;
    logs: string[];
    mode?: 'first' | 'followup';
    summaryPosted?: boolean;
    threadsProcessed?: number;
    filesReviewed?: number;
    excludedFiles?: string[];
    chunksProcessed?: number;
    tokenUsage?: {
        prompt: number;
        completion: number;
        total: number;
    };
}

export interface TestConfig {
    useRealOpenAI?: boolean;
    useRealADO?: boolean;
    mockOpenAIError?: boolean;
    fileExtensions?: string;
    fileExcludes?: string;
    expectedFilesReviewed?: number;
    envOverrides?: Record<string, any>;
    timeout?: number;
}

export class TestRunner {
    private originalEnv: Record<string, any> = {};
    private logs: string[] = [];
    private restoreConsoleCallbacks: (() => void)[] = [];
    private tempDirs: string[] = [];

    constructor() {
        // Capture original environment
        this.captureOriginalEnv();
        // Override console methods to capture logs
        this.setupLogCapture();
    }

    private captureOriginalEnv() {
        const envVars = [
            'AZURE_DEVOPS_PAT',
            'AZURE_OPENAI_ENDPOINT',
            'AZURE_OPENAI_KEY',
            'USE_REAL_OPENAI',
            'USE_REAL_ADO_API',
            'System.TeamProject',
            'Build.Reason',
            'System.TeamFoundationCollectionUri',
            'System.TeamProjectId',
            'System.PullRequest.PullRequestId',
            'Build.Repository.Name',
            'System.PullRequest.TargetBranchName',
            'System.PullRequest.TargetBranch',
            'TEST_SOURCE_REPO_PATH',
            'TEST_TASK_RESULT',
            'TEST_TASK_RESULT_MESSAGE',
            'TEST_FILE_EXTENSIONS',
            'TEST_FILE_EXCLUDES',
            'TEST_ITERATION_COUNT',
            'TEST_REVIEW_ENGINE',
            'TEST_OCR_COMMAND',
            'TEST_OCR_RESULT'
        ];

        envVars.forEach(key => {
            this.originalEnv[key] = process.env[key];
        });
    }

    private setupLogCapture() {
        for (const method of ['log', 'info', 'warn', 'error'] as const) {
            const original = console[method];
            console[method] = (...args: any[]) => {
                this.logs.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' '));
                original(...args);
            };
            this.restoreConsoleCallbacks.push(() => {
                console[method] = original;
            });
        }
    }

    private restoreEnvironment() {
        Object.keys(this.originalEnv).forEach(key => {
            if (this.originalEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = this.originalEnv[key];
            }
        });

        for (const dir of this.tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    async runPreset(presetName: string): Promise<TestResult> {
        const config = testConfigs[presetName];
        if (!config) {
            throw new Error(`Unknown preset: ${presetName}`);
        }

        return this.runWithConfig(config);
    }

    async runWithConfig(config: TestConfig): Promise<TestResult> {
        try {
            MockManager.resetMocks();
            await import('./mock-task-lib');

            // Setup environment
            this.setupEnvironment(config);

            // Setup mocks
            MockManager.setupAPIMocks(config);

            // Clear previous logs
            this.logs = [];

            // Run the main function
            let success = false;
            let errorMessage = '';

            try {
                const { Main } = await import('../main');
                await Main.Main();
                success = true;
            } catch (e: any) {
                errorMessage = e.message || String(e);
                success = false;
            }

            // Analyze results
            const result = this.analyzeResults(success, errorMessage, config);

            return result;

        } finally {
            // Always restore environment
            this.restoreEnvironment();
        }
    }

    private setupEnvironment(config: TestConfig) {
        const sourceRepoPath = this.createLocalGitFixture();
        // Set default test environment
        const defaultEnv = {
            'AZURE_DEVOPS_PAT': config.useRealADO ? process.env.AZURE_DEVOPS_PAT : 'test-pat',
            'System.TeamProject': 'DataScienceSolutions',
            'Build.Reason': 'PullRequest',
            'System.TeamFoundationCollectionUri': 'https://dev.azure.com/scalenegroup/',
            'System.TeamProjectId': 'da72e5de-9de9-480e-8381-2dd6b155b6f3',
            'System.PullRequest.PullRequestId': '1442',
            'Build.Repository.Name': 'azure-devops-ai-code-review-pipeline',
            'System.PullRequest.TargetBranchName': 'main',
            'System.PullRequest.TargetBranch': 'refs/heads/main',
            'USE_REAL_OPENAI': config.useRealOpenAI ? '1' : '0',
            'USE_REAL_ADO_API': config.useRealADO ? '1' : '0',
            'TEST_SOURCE_REPO_PATH': sourceRepoPath,
            'TEST_TASK_RESULT': undefined,
            'TEST_TASK_RESULT_MESSAGE': undefined,
            'TEST_FILE_EXTENSIONS': config.fileExtensions,
            'TEST_FILE_EXCLUDES': config.fileExcludes,
            'TEST_ITERATION_COUNT': undefined,
            'TEST_REVIEW_ENGINE': config.envOverrides?.TEST_REVIEW_ENGINE,
            'TEST_OCR_COMMAND': config.envOverrides?.TEST_OCR_COMMAND,
            'TEST_OCR_RESULT': config.envOverrides?.TEST_OCR_RESULT
        };

        // Apply defaults
        Object.entries(defaultEnv).forEach(([key, value]) => {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        });

        // Apply overrides
        if (config.envOverrides) {
            Object.entries(config.envOverrides).forEach(([key, value]) => {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            });
        }

        // Set OpenAI credentials if using real API
        if (config.useRealOpenAI) {
            process.env['AZURE_OPENAI_ENDPOINT'] = process.env['AZURE_OPENAI_ENDPOINT'] || 'https://test.openai.azure.com/';
            process.env['AZURE_OPENAI_KEY'] = process.env['AZURE_OPENAI_KEY'] || 'test-key';
        }
    }

    private createLocalGitFixture(): string {
        const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-local-'));
        this.tempDirs.push(repoPath);

        const runGit = (args: string[]) => {
            execFileSync('git', args, {
                cwd: repoPath,
                stdio: ['ignore', 'ignore', 'ignore'],
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: 'AI Review Test',
                    GIT_AUTHOR_EMAIL: 'ai-review-test@example.com',
                    GIT_COMMITTER_NAME: 'AI Review Test',
                    GIT_COMMITTER_EMAIL: 'ai-review-test@example.com'
                }
            });
        };

        fs.mkdirSync(path.join(repoPath, 'demo', 'config'), { recursive: true });
        fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'AGENTS.md'), '# Test Review Instructions\nOnly flag real bugs.');
        fs.writeFileSync(path.join(repoPath, 'demo', 'config', 'database.yaml'), [
            'database:',
            '  host: old.example.test',
            '  poolSize: 5'
        ].join('\n'));
        fs.writeFileSync(path.join(repoPath, 'src', 'config.ts'), 'export const value = 1;\n');

        runGit(['init', '-b', 'main']);
        runGit(['add', '.']);
        runGit(['commit', '-m', 'base']);
        runGit(['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
        runGit(['checkout', '-b', 'feature']);

        fs.writeFileSync(path.join(repoPath, 'demo', 'config', 'database.yaml'), [
            'database:',
            '  host: new.example.test',
            '  poolSize: 10'
        ].join('\n'));
        fs.writeFileSync(path.join(repoPath, 'src', 'config.ts'), 'export const value = 2;\n');

        runGit(['add', '.']);
        runGit(['commit', '-m', 'feature changes']);

        return repoPath;
    }

    private analyzeResults(success: boolean, errorMessage: string, config: TestConfig): TestResult {
        const result: TestResult = {
            success: success && process.env['TEST_TASK_RESULT'] !== 'Failed',
            error: process.env['TEST_TASK_RESULT'] === 'Failed'
                ? process.env['TEST_TASK_RESULT_MESSAGE']
                : (success ? undefined : errorMessage),
            logs: [...this.logs]
        };

        // Analyze logs for additional metadata
        const logText = this.logs.join(' ');

        // Determine mode
        if (logText.includes('FOLLOW-UP mode')) {
            result.mode = 'followup';
        } else {
            result.mode = 'first';
        }

        // Check if summary was posted
        result.summaryPosted = logText.includes('Completed summary review') || logText.includes('Summary posted') || logText.includes('AI Code Review completed successfully');

        // Count threads processed (rough estimate from logs)
        const threadMatches = logText.match(/thread/g);
        result.threadsProcessed = threadMatches ? threadMatches.length : 0;

        // Estimate files reviewed
        if (config.expectedFilesReviewed) {
            result.filesReviewed = config.expectedFilesReviewed;
        }

        // Extract excluded files
        if (config.fileExcludes) {
            result.excludedFiles = config.fileExcludes.split(',').map(f => f.trim());
        }

        // Mock token usage for now
        result.tokenUsage = {
            prompt: 100,
            completion: 50,
            total: 150
        };

        // Mock chunks processed
        result.chunksProcessed = logText.includes('chunking') || logText.includes('Diff collected') ? 2 : 1;

        return result;
    }

    dispose() {
        this.restoreEnvironment();
        for (const restore of this.restoreConsoleCallbacks.splice(0)) {
            restore();
        }
    }
}
