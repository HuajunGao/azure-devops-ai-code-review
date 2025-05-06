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
        const extensionVersion = '1.0.32';
        const endpointUrl = tl.getInput('azureOpenAiDeploymentEndpointUrl', true)!;
        const apiKey = tl.getInput('azureOpenAiApiKey', true)!;
        const apiVersion = tl.getInput('azureOpenAiApiVersion', true)!;
        const fileExtensions = tl.getInput('fileExtensions', false);
        const filesToExclude = tl.getInput('fileExcludes', false);
        const additionalPrompts = tl.getInput('additionalPrompts', false)?.split(','); // Split additional prompts by comma
        const promptTokensPricePerMillionTokens = parseFloat(tl.getInput('promptTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for prompts
        const completionTokensPricePerMillionTokens = parseFloat(tl.getInput('completionTokensPricePerMillionTokens', false) ?? '0.'); // Cost per million tokens for completions
        const maxTokens = parseInt(tl.getInput('maxTokens', false) ?? '16384'); // Maximum tokens
        const reviewWholeDiffAtOnce = tl.getBoolInput('reviewWholeDiffAtOnce', false); // Option to review the whole diff at once
        const addCostToComments = tl.getBoolInput('addCostToComments', false); // Option to include cost in comments
        const overwriteComments = tl.getInput('overwriteComments', false)!;
        const modelTop_p = parseFloat(tl.getInput('modelTemperature', false) ?? '1.0'); // Model Top_p
        const modelTemperature = parseFloat(tl.getInput('modelTemperature', false) ?? '1.0'); // Model Temperature


        //Pull the Model Name from the URI
        function getDeploymentName(url: string): string {
            const regex = /deployments\/([^\/]+)/;
            const match = url.match(regex);
            if (match && match[1]) {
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
            modelUsed = "Unknown";            
        }

        console.info("Deployment Name:", modelUsed);

        // Instantiate Repository and PullRequest objects
        this._repository = new Repository();
        this._pullRequest = new PullRequest();

        // Get the list of changed files to review
        let filesToReview = await this._repository.GetChangedFiles(fileExtensions, filesToExclude);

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
        let fullDiff = ''; // Variable to accumulate full diff if reviewing all at once

        // Loop through each file to review individually
        for (let index = 0; index < filesToReview.length; index++) {
            const fileToReview = filesToReview[index];

            // Get the diff for the current file
            let diff = await this._repository.GetDiff(fileToReview);

            if (!reviewWholeDiffAtOnce) {
                // Perform code review for the single file diff
                let review = await this._chatCompletion.PerformCodeReview(diff, fileToReview);
                promptTokensTotal += review.promptTokens; // Accumulate prompt tokens used
                completionTokensTotal += review.completionTokens; // Accumulate completion tokens used

                // Add comments based on review response
                if (review.response.indexOf('NO_COMMENT') < 0) {
                    console.info(`Completed review of file ${fileToReview}`);
                    await this._pullRequest.AddComment(fileToReview, review.response); // Add comment if there are any
                } else {
                    console.info(`No comments for file ${fileToReview}`);
                }

                // Update progress percentage based on reviewed files
                tl.setProgress((fileToReview.length / 100) * index, 'Performing Code Review');
            } else {
                // Accumulate diff for full diff review
                fullDiff += diff;
            }
        }

        // If reviewing the entire diff at once, process it
        if (reviewWholeDiffAtOnce) {
            let review = await this._chatCompletion.PerformCodeReview(fullDiff, 'Full Diff');
            promptTokensTotal += review.promptTokens; // Accumulate prompt tokens used
            completionTokensTotal += review.completionTokens; // Accumulate completion tokens used

            let comment = review.response; // Get the review response comment
            if (addCostToComments) {
                // Calculate cost for tokens and add to the comment
                const promptTokensCost = promptTokensTotal * (promptTokensPricePerMillionTokens / 1000000);
                const completionTokensCost = completionTokensTotal * (completionTokensPricePerMillionTokens / 1000000);
                const totalCostString = (promptTokensCost + completionTokensCost).toFixed(6);
                comment += `\n\n💰 _It cost $${totalCostString} to create this review_`;
                comment += `\n🤖 _Model used: ${modelUsed}_`;
                comment += `\n✅ _Extension version: ${extensionVersion}_`;
            }

            // Add comment for the full diff review
            if (review.response.indexOf('NO_COMMENT') < 0) {
                console.info(`Completed review for ${filesToReview.length} files`);
                await this._pullRequest.AddComment("", comment); // Add full diff comment
            } else {
                console.info(`No comments for full diff`);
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

        // Set the final result of the task as successful
        tl.setResult(tl.TaskResult.Succeeded, "Pull Request reviewed.");
    }
}

Main.Main();