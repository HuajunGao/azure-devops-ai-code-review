import { TestConfig } from './test-runner';

export const testConfigs: Record<string, TestConfig> = {
    basic: {
        useRealOpenAI: false,
        useRealADO: false,
        fileExtensions: '.ts,.js',
        expectedFilesReviewed: 3,
        envOverrides: {
            TEST_ITERATION_COUNT: '1'
        }
    },

    'first-review': {
        useRealOpenAI: false,
        useRealADO: false,
        fileExtensions: '.ts,.js,.json',
        expectedFilesReviewed: 5,
        envOverrides: {
            TEST_ITERATION_COUNT: '1'
        }
    },

    'follow-up': {
        useRealOpenAI: false,
        useRealADO: false,
        envOverrides: {
            'System.PullRequest.PullRequestId': '1442'
        },
        fileExtensions: '.yaml',
        expectedFilesReviewed: 2
    },

    'large-diff': {
        useRealOpenAI: false,
        useRealADO: false,
        fileExtensions: '.yaml',
        expectedFilesReviewed: 10
    },

    'real-openai': {
        useRealOpenAI: true,
        useRealADO: false,
        timeout: 60000
    },

    'real-ado': {
        useRealOpenAI: false,
        useRealADO: true,
        timeout: 30000
    },

    'full-integration': {
        useRealOpenAI: true,
        useRealADO: true,
        timeout: 90000
    }
};

export const defaultConfig: TestConfig = {
    useRealOpenAI: false,
    useRealADO: false,
    fileExtensions: '.ts,.js',
    expectedFilesReviewed: 3
};
