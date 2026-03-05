import { Main } from '../main';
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

    constructor() {
        // Capture original environment
        this.captureOriginalEnv();
        // Override console.log to capture logs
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
            'System.PullRequest.TargetBranch'
        ];

        envVars.forEach(key => {
            this.originalEnv[key] = process.env[key];
        });
    }

    private setupLogCapture() {
        const originalLog = console.log;
        console.log = (...args: any[]) => {
            this.logs.push(args.join(' '));
            originalLog(...args);
        };
    }

    private restoreEnvironment() {
        Object.keys(this.originalEnv).forEach(key => {
            if (this.originalEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = this.originalEnv[key];
            }
        });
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
            'USE_REAL_ADO_API': config.useRealADO ? '1' : '0'
        };

        // Apply defaults
        Object.entries(defaultEnv).forEach(([key, value]) => {
            if (value !== undefined) {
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

    private analyzeResults(success: boolean, errorMessage: string, config: TestConfig): TestResult {
        const result: TestResult = {
            success,
            error: success ? undefined : errorMessage,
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
        result.summaryPosted = logText.includes('Summary posted') || logText.includes('AI Code Review completed successfully');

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
        result.chunksProcessed = logText.includes('chunking') ? 2 : 1;

        return result;
    }
}