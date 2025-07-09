import tl = require('azure-pipelines-task-lib/task');
import { AzureOpenAI } from 'openai';
import { ChatCompletion } from './chatCompletion';
import { Repository } from './repository';
import { PullRequest } from './pullrequest';
import "@azure/openai/types";

export class Main {
    private static _chatCompletion: ChatCompletion;
    private static _repository: Repository;
    private static _pullRequest: PullRequest;

    public static async Main(): Promise<void> {
        // Check if the pipeline was triggered by a Pull Request
        if (tl.getVariable('Build.Reason') !== 'PullRequest') {
            tl.setResult(tl.TaskResult.Skipped, "This task must only be used when triggered by a Pull Request.");
            return; // Exit if not triggered by Pull Request
        }

        // Ensure that the OAuth token access is allowed
        if (!tl.getVariable('System.AccessToken')) {
            tl.setResult(tl.TaskResult.Failed, "'Allow Scripts to Access OAuth Token' must be enabled. See https://learn.microsoft.com/en-us/azure/devops/pipelines/build/options?view=azure-devops#allow-scripts-to-access-the-oauth-token for more information");
            return; // Exit if OAuth token is not available
        }

        // Retrieve necessary inputs for Azure OpenAI configuration
        const extensionVersion = '2.0.8';
        const endpointUrl = tl.getInput('azureOpenAiDeploymentEndpointUrl', true)!;
        const apiKey = tl.getInput('azureOpenAiApiKey', true)!;
        const apiVersion = tl.getInput('azureOpenAiApiVersion', true)!;
        const fileExtensions = tl.getInput('fileExtensions', false);
        const filesToExclude = tl.getInput('fileExcludes', false);
        const foldersToExclude = tl.getInput('folderExcludes', false);
        const additionalPrompts = tl.getInput('additionalPrompts', false)?.split(','); // Split additional prompts by comma
        const promptTokensPricePerMillionTokens = parseFloat(tl.getInput('promptTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for prompts
        const completionTokensPricePerMillionTokens = parseFloat(tl.getInput('completionTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for completions
        const maxTokens = parseInt(tl.getInput('maxTokens', false) ?? '16384'); // Maximum tokens
        // Determine if line-by-line review input was provided; default to true when not set
        const _enableInput = tl.getInput('enableLineByLineReview', false);
        const enableLineByLineReview: boolean = _enableInput !== undefined
            ? tl.getBoolInput('enableLineByLineReview', false)
            : true;
        const addCostToComments = tl.getBoolInput('addCostToComments', false); // Option to include cost in comments
        const overwriteComments = tl.getInput('overwriteComments', false)!;
        const modelTop_p = parseFloat(tl.getInput('modelTop_p', false) ?? '1.0'); // Model Top_p
        const modelTemperature = parseFloat(tl.getInput('modelTemperature', false) ?? '1.0'); // Model Temperature


        //Pull the Model Name from the URI
        function getDeploymentName(url: string): string {
            const regex = /deployments\/([^/]+)/;
            const match = regex.exec(url);
            if (match?.[1]) {
                return match[1];
            } else {
                throw new Error("Deployment name not found in the URL");
            }
        }

        // Initialize Azure OpenAI client
        const client = new AzureOpenAI({
            endpoint: endpointUrl,
            apiKey: apiKey,
            apiVersion: apiVersion,
        });

        let modelUsed = "";
        try {
            // Keep track of the model used (on reviews and log)
            modelUsed = getDeploymentName(endpointUrl);
        } catch (error) {
            console.warn(`Failed to extract deployment name from URL: ${error}`);
            modelUsed = "Unknown";
        }

        console.info("Deployment Name:", modelUsed);

        // Instantiate Repository and PullRequest objects
        this._repository = new Repository();
        this._pullRequest = new PullRequest();

        // Get the list of changed files to review
        let filesToReview = await this._repository.GetChangedFiles(fileExtensions, filesToExclude, foldersToExclude);

        // Early exit if no files to review
        if (!filesToReview || filesToReview.length === 0) {
            console.info("No files found to review based on the specified filters.");
            tl.setResult(tl.TaskResult.Skipped, "No files found to review.");
            return;
        }

        // Instantiate ChatCompletion to manage code review interactions
        this._chatCompletion = new ChatCompletion(
            client,
            tl.getBoolInput('reviewBugs', true),
            tl.getBoolInput('reviewPerformance', true),
            tl.getBoolInput('reviewBestPractices', true),
            additionalPrompts,
            maxTokens,
            modelTop_p,
            modelTemperature,
            filesToReview.length
        );

        // Clear existing comments from the pull request
        if (overwriteComments) {
            await this._pullRequest.DeleteComments();
        }

        // Set progress for the task
        tl.setProgress(0, 'Performing Code Review');

        // Initialize counters for token usage
        let promptTokensTotal = 0;
        let completionTokensTotal = 0;

        // Approach 1: Generate summary-only review for all files combined using enhanced diff
        console.info('Generating summary for all files combined using enhanced numbered diff...');
        let fullNumberedDiff = '';
        
        try {
            // Build the full numbered diff from all files using enhanced diff
            for (const fileToReview of filesToReview) {
                const enhancedDiff = await this._repository.GetEnhancedDiff(fileToReview);
                if (enhancedDiff.numberedDiff && enhancedDiff.numberedDiff.length > 0) {
                    const numberedDiffText = enhancedDiff.numberedDiff.join('\n');
                    fullNumberedDiff += `\n\n--- ${fileToReview} ---\n${numberedDiffText}`;
                    console.info(`Added enhanced diff for ${fileToReview}: ${enhancedDiff.addedLines.length} additions, ${enhancedDiff.removedLines.length} deletions`);
                } else {
                    console.warn(`No enhanced diff content found for file: ${fileToReview}`);
                }
            }

            // Check if we have any diff content to review
            if (!fullNumberedDiff || fullNumberedDiff.trim().length === 0) {
                console.info("No diff content found in any files.");
                tl.setResult(tl.TaskResult.Skipped, "No code changes to review.");
                return;
            }

        } catch (error) {
            console.error(`Error building full enhanced diff: ${error}`);
            tl.setResult(tl.TaskResult.Failed, `Failed to retrieve enhanced file diffs: ${error}`);
            return;
        }

        // Generate summary for the full enhanced diff
        let summaryResult;
        try {
            summaryResult = await this._chatCompletion.GenerateSummary(fullNumberedDiff, 'Full Enhanced Diff');
            promptTokensTotal += summaryResult.promptTokens;
            completionTokensTotal += summaryResult.completionTokens;
        } catch (error) {
            console.error(`Error generating summary: ${error}`);
            tl.setResult(tl.TaskResult.Failed, `Failed to generate code review summary: ${error}`);
            return;
        }

        // If the enableLineByLineReview option is enabled, do line-by-line reviews
        if (enableLineByLineReview) {
            // Approach 2: Generate line-by-line review for each file individually using the enhanced diff with precise line targeting
            console.info('Generating line-by-line reviews for individual files with enhanced diff analysis...');

            for (let index = 0; index < filesToReview.length; index++) {
                const fileToReview = filesToReview[index];
                
                try {
                    // Get the enhanced diff with structured line data
                    const enhancedDiff = await this._repository.GetEnhancedDiff(fileToReview);
                    
                    // Skip files with no meaningful changes
                    if (!enhancedDiff.diff || enhancedDiff.diff.trim().length === 0) {
                        console.info(`Skipping ${fileToReview} - no diff content`);
                        continue;
                    }

                    // Log enhanced diff insights for debugging
                    console.info(`Enhanced diff analysis for ${fileToReview}: ${enhancedDiff.addedLines.length} additions, ${enhancedDiff.removedLines.length} deletions`);

                    // Use the numbered diff for better AI analysis
                    const numberedDiffText = enhancedDiff.numberedDiff.join('\n');

                    // Generate line-by-line comments using both the summary context and enhanced diff data
                    console.info(`Processing line-by-line review for file: ${fileToReview}`);
                    const lineReviewResult = await this._chatCompletion.PerformLineByLineReview(
                        numberedDiffText, 
                        summaryResult.summary, 
                        fileToReview
                    );
                    
                    // Track tokens for line review
                    promptTokensTotal += lineReviewResult.promptTokens;
                    completionTokensTotal += lineReviewResult.completionTokens;

                    // Add line-specific comments with enhanced precision
                    if (lineReviewResult.comments && lineReviewResult.comments.length > 0) {
                        for (const lineComment of lineReviewResult.comments) {
                            if (lineComment.comment && lineComment.comment.indexOf('NO_COMMENT') < 0) {
                                // Validate line number against enhanced diff data for accuracy
                                const isValidLine = enhancedDiff.addedLines.some(line => line.lineNumber === lineComment.lineNumber) ||
                                                  enhancedDiff.removedLines.some(line => line.lineNumber === lineComment.lineNumber);
                                
                                if (isValidLine || lineComment.lineNumber > 0) {
                                    console.info(`Adding line comment for ${lineComment.fileName} at line ${lineComment.lineNumber}`);
                                    await this._pullRequest.AddComment(lineComment.fileName, lineComment.comment, lineComment.lineNumber);
                                } else {
                                    console.warn(`Skipping invalid line number ${lineComment.lineNumber} for ${lineComment.fileName}`);
                                }
                            }
                        }
                        console.info(`Completed line review for ${fileToReview} - Added ${lineReviewResult.comments.length} line comments`);
                    } else {
                        console.info(`No line comments generated for ${fileToReview}`);
                    }

                } catch (error) {
                    console.error(`Error processing line-by-line review for ${fileToReview}: ${error}`);
                    // Fallback to regular diff if enhanced diff fails
                    try {
                        console.info(`Falling back to regular diff for ${fileToReview}`);
                        const diff = await this._repository.GetDiff(fileToReview);
                        if (diff && diff.trim().length > 0) {
                            const lineReviewResult = await this._chatCompletion.PerformLineByLineReview(diff, summaryResult.summary, fileToReview);
                            promptTokensTotal += lineReviewResult.promptTokens;
                            completionTokensTotal += lineReviewResult.completionTokens;
                            
                            if (lineReviewResult.comments && lineReviewResult.comments.length > 0) {
                                for (const lineComment of lineReviewResult.comments) {
                                    if (lineComment.comment && lineComment.comment.indexOf('NO_COMMENT') < 0) {
                                        await this._pullRequest.AddComment(lineComment.fileName, lineComment.comment, lineComment.lineNumber);
                                    }
                                }
                            }
                        }
                    } catch (fallbackError) {
                        console.error(`Fallback also failed for ${fileToReview}: ${fallbackError}`);
                    }
                }

                // Update progress percentage based on reviewed files
                tl.setProgress(((index + 1) / filesToReview.length) * 100, 'Performing Code Review');
            }
        }

        // If token pricing is specified, compute and log cost details
        if (promptTokensPricePerMillionTokens !== 0 || completionTokensPricePerMillionTokens !== 0) {
            const promptTokensCost = promptTokensTotal * (promptTokensPricePerMillionTokens / 1000000);
            const completionTokensCost = completionTokensTotal * (completionTokensPricePerMillionTokens / 1000000);
            const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);

            // Add ModelName
            console.info(`🤖 Model Used              : ${modelUsed}`);
            console.info(`🤖 Model Temperature       : ${modelTemperature}`);
            console.info(`🤖 Model Top_p             : ${modelTop_p}`);


            // Log cost analysis details
            console.info(`--- Cost Analysis ---`);
            console.info(`🪙 Total Prompt Tokens     : ${promptTokensTotal}`);
            console.info(`🪙 Total Completion Tokens : ${completionTokensTotal}`);
            console.info(`💵 Input Tokens Cost       : ${promptTokensCost.toFixed(6)} $`);
            console.info(`💵 Output Tokens Cost      : ${completionTokensCost.toFixed(6)} $`);
            console.info(`💰 Total Cost              : ${totalCostString} $`);
        }

        // Prepare and add the summary comment
        let comment = summaryResult.summary;
        if (addCostToComments) {
            // Calculate cost for tokens and add to the comment
            const promptTokensCost = promptTokensTotal * (promptTokensPricePerMillionTokens / 1000000);
            const completionTokensCost = completionTokensTotal * (completionTokensPricePerMillionTokens / 1000000);
            const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);
            comment += `\n\n💰 _It cost $${totalCostString} to create this review_`;
            comment += `\n💵 Input Tokens: ${promptTokensTotal} (${promptTokensCost.toFixed(6)} $)`;
            comment += `\n💵 Output Tokens: ${completionTokensTotal} (${completionTokensCost.toFixed(6)} $)`;
            comment += `\n🤖 _Model used: ${modelUsed}_`;
            comment += `\n✅ _Extension version: ${extensionVersion}_`;
        }

        // Add comment for the full diff review
        if (summaryResult.summary && summaryResult.summary.indexOf('NO_COMMENT') < 0) {
            console.info(`Completed summary review for ${filesToReview.length} files`);
            await this._pullRequest.AddComment("", comment); // Add full diff summary comment
        } else {
            console.info(`No comments for full diff summary`);
        }

        // Set the final result of the task as successful
        tl.setResult(tl.TaskResult.Succeeded, "Pull Request reviewed.");
    }
}

Main.Main();