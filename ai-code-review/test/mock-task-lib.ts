// This module monkey-patches the azure-pipelines-task-lib at runtime
// to provide test values when running locally

const originalModule = require('azure-pipelines-task-lib/task');

// Store original functions
const originalGetVariable = originalModule.getVariable;
const originalGetInput = originalModule.getInput;
const originalSetResult = originalModule.setResult;

// console.log('🔧 Monkey-patching azure-pipelines-task-lib for local testing...');

// Override getVariable to provide PAT from environment
originalModule.getVariable = function (name: string) {
    // console.log(`📋 getVariable called: ${name}`);

    if (name === 'System.AccessToken') {
        const pat = process.env['AZURE_DEVOPS_PAT'];
        // console.log(`🔑 Returning PAT for System.AccessToken: ${pat ? '[SET]' : '[NOT SET]'}`);
        return pat;
    }

    if (name === 'Build.Reason') {
        return process.env['Build.Reason'] || process.env['BUILD_REASON'] || 'PullRequest';
    }

    if (name === 'System.PullRequest.TargetBranchName') {
        return process.env['System.PullRequest.TargetBranchName'] || 'main';
    }

    if (name === 'System.PullRequest.TargetBranch') {
        return process.env['System.PullRequest.TargetBranch'] || 'refs/heads/main';
    }

    // Try environment variable first, then fall back to original
    const envValue = process.env[name];
    if (envValue) {
        // console.log(`🌍 Returning env value for ${name}: [SET]`);
        return envValue;
    }

    return originalGetVariable.call(this, name);
};

// Override getInput to provide test values
originalModule.getInput = function (name: string, required?: boolean) {
    // console.log(`📝 getInput called: ${name}`);

    const mapping: Record<string, string> = {
        azureOpenAiDeploymentEndpointUrl: process.env['AZURE_OPENAI_ENDPOINT'] || 'https://example.com/deployments/dummy',
        azureOpenAiApiKey: process.env['AZURE_OPENAI_KEY'] || 'fake-key',
        azureOpenAiApiVersion: process.env['AZURE_OPENAI_API_VERSION'] || '2024-06-01-preview',
        fileExtensions: process.env['TEST_FILE_EXTENSIONS'] || '.ts',
        fileExcludes: process.env['TEST_FILE_EXCLUDES'] || '',
        folderExcludes: process.env['TEST_FOLDER_EXCLUDES'] || '',
        additionalPrompts: process.env['TEST_ADDITIONAL_PROMPTS'] || '',
        repoInstructionFiles: process.env['TEST_REPO_INSTRUCTION_FILES'] || 'AGENTS.md,.ai-review.md',
        includeRepoContext: process.env['TEST_INCLUDE_REPO_CONTEXT'] || 'true',
        reviewEngine: process.env['TEST_REVIEW_ENGINE'] || 'azureOpenAI',
        ocrCommand: process.env['TEST_OCR_COMMAND'] || 'ocr',
        ocrSummaryEngine: process.env['TEST_OCR_SUMMARY_ENGINE'] || 'ocr',
        ocrFollowUpMinSeverity: process.env['TEST_OCR_FOLLOW_UP_MIN_SEVERITY'] || 'high',
        ocrFollowUpIncrementalDiff: process.env['TEST_OCR_FOLLOW_UP_INCREMENTAL_DIFF'] || 'true',
        repoContextMaxTokens: process.env['TEST_REPO_CONTEXT_MAX_TOKENS'] || '6000',
        fileContextLines: process.env['TEST_FILE_CONTEXT_LINES'] || '80',
        promptTokensPricePerMillionTokens: process.env['PROMPT_TOKENS_PRICE'] || '0',
        completionTokensPricePerMillionTokens: process.env['COMPLETION_TOKENS_PRICE'] || '0',
        maxTokens: process.env['TEST_MAX_TOKENS'] || '16384',
        enableLineByLineReview: process.env['ENABLE_LINE_BY_LINE_REVIEW'] || 'true',
        enableFollowUpReview: process.env['ENABLE_FOLLOW_UP_REVIEW'] || 'true',
        addCostToComments: process.env['ADD_COST_TO_COMMENTS'] || 'false',
        overwriteComments: process.env['OVERWRITE_COMMENTS'] || '',
        modelTop_p: process.env['MODEL_TOP_P'] || '1.0',
        modelTemperature: process.env['MODEL_TEMPERATURE'] || '1.0',
        modelReasoningEffort: process.env['MODEL_REASONING_EFFORT'] || 'NONE',
        lowestPriorityToReview: process.env['LOWEST_PRIORITY_TO_REVIEW'] || 'HIGH',
        reviewBugs: 'true',
        reviewPerformance: 'true',
        reviewBestPractices: 'true',
        sourceRepoPath: process.env['TEST_SOURCE_REPO_PATH'] || ''
    };

    const result = mapping[name] ?? '';
    // console.log(`📝 getInput(${name}) = ${result ? '[SET]' : '[EMPTY]'}`);
    return result;
};

// Override getBoolInput to handle boolean inputs
originalModule.getBoolInput = function (name: string, required?: boolean) {
    // console.log(`🔘 getBoolInput called: ${name}`);

    const mapping: Record<string, boolean> = {
        reviewBugs: true,
        reviewPerformance: true,
        reviewBestPractices: true,
        enableLineByLineReview: true,
        enableFollowUpReview: true,
        addCostToComments: false,
        includeRepoContext: true,
        ocrFollowUpIncrementalDiff: (process.env['TEST_OCR_FOLLOW_UP_INCREMENTAL_DIFF'] || 'true') === 'true'
    };

    const result = mapping[name] ?? false;
    // console.log(`🔘 getBoolInput(${name}) = ${result}`);
    return result;
};

originalModule.setResult = function (result: any, message: string, done?: boolean) {
    process.env['TEST_TASK_RESULT'] = originalModule.TaskResult?.[result] ?? String(result);
    process.env['TEST_TASK_RESULT_MESSAGE'] = message;
    return originalSetResult.call(this, result, message, done);
};

console.log('✅ Task lib monkey-patch complete');

export default originalModule;
