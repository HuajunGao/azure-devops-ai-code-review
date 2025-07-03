import tl = require('azure-pipelines-task-lib/task');
import { encode } from 'gpt-tokenizer';
import { AzureOpenAI } from 'openai';

export class ChatCompletion {
    private readonly systemMessage: string = ''; // Initialize an empty system message
    private readonly baseReviewCriteria: string = ''; // Shared criteria for both summary and line review
    private readonly summarySystemPrompt: string = ''; // System prompt for summary generation
    private readonly lineReviewSystemPrompt: string = ''; // System prompt for line-by-line review
    modelTemperature: number = 1.0; // Model Temperature
    modelTop_p: number = 1.0; // Model Top_p

    constructor(
        private readonly _openAi: AzureOpenAI, // OpenAI instance for generating text
        checkForBugs: boolean = false, // Flag to check for bugs in the code
        checkForPerformance: boolean = false, // Flag to check for performance issues
        checkForBestPractices: boolean = false, // Flag to check for adherence to best practices
        additionalPrompts: string[] = [], // Array for any additional prompts to include
        private readonly _maxTokens: number = 16384, // Maximum tokens allowed for a request
        modelTop_p: number = 1.0, // Model Top_p
        modelTemperature: number = 1.0, // Model Temperature
        numberOfFilesToReview: number = 1 // Number of files in the pull request to review
    ) {
        // Constructing the LLM params
        this.modelTop_p = modelTop_p;
        this.modelTemperature = modelTemperature;

        // Create shared review criteria that both functions will use
        this.baseReviewCriteria = `Focus on the following areas:
        ${checkForBugs ? '- If there are any bugs, highlight them' : ''}
        ${checkForPerformance ? '- If there are major performance problems, highlight them' : ''}
        ${checkForBestPractices ? '- Provide details on missed use of best-practices' : ''}
        ${additionalPrompts.length > 0 ? additionalPrompts.map(str => `- ${str}`).join('\n') : ''}
        
        Guidelines:
        - Do not highlight minor issues and nitpicks
        - Only provide instructions for improvements
        - If you have no specific instructions for a certain topic, then do not mention the topic at all
        - If you have no instructions for code then respond with NO_COMMENT only, otherwise provide your instructions`;

        // Summary system prompt
        this.summarySystemPrompt = `You are a code reviewer. Generate a concise summary of code changes in markdown format.
        
        ${this.baseReviewCriteria}
        
        You are provided with code changes (diffs) in a unidiff format.
        
        The response should be in markdown format:
        - Use bullet points if you have multiple comments. Utilize emojis to make your comments more engaging
        - Use the code block syntax for larger code snippets but do not wrap the whole response in a code block
        - Use inline code syntax for smaller inline code snippets
        
        Include:
        - Main purpose of the changes
        - Key modifications made
        - Potential impact
        - Overall assessment based on the review criteria above`;

        // Line-by-line review system prompt
        this.lineReviewSystemPrompt = `You are a code reviewer. Based on the provided summary context, generate specific line-by-line comments for CRITICAL ISSUES ONLY.
        
        ${this.baseReviewCriteria}
        
        IMPORTANT: Only comment on critical issues such as:
        - Serious bugs or logical errors
        - Major security vulnerabilities
        - Significant performance problems
        - Critical best practice violations that could cause major issues
        
        DO NOT comment on:
        - Minor formatting or style issues
        - Trivial improvements
        - Non-critical suggestions
        - Code that is working correctly but could be slightly optimized
        
        Format each comment as: "Line X: [specific comment about that critical issue]"
        If no critical issues are found, respond with "NO_CRITICAL_ISSUES"
        Ensure your line comments focus only on the most important problems that must be addressed.`;

        // If there are multiple files, append specific instructions for tabulated comments
        if (numberOfFilesToReview > 1) {
            this.baseReviewCriteria += `
        Create table that lists the files and their respective comments. For example:

        Summary of changes: ...

        Feedback on files:
        | File Name | Comments |
        | --- | --- |
        | file1.cs | - comment1 |
        | file2.js | - comment2<br>- comment3 |
        | file3.py | No comments |
        | styles.css | - comment4 |
        `;
        }
    }

    private doesMessageExceedTokenLimit(message: string, tokenLimit: number): boolean {
        let tokens = encode(message); // Encode the message to count tokens
        return tokens.length > tokenLimit; // Check if token count exceeds limit
    }

    public async GenerateSummary(diff: string, fileName: string): Promise<{ summary: string, promptTokens: number, completionTokens: number }> {
        // Check token limits before processing
        if (this.doesMessageExceedTokenLimit(diff + this.summarySystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to generate summary for ${fileName} as it exceeds token limits.`);
            return { summary: '', promptTokens: 0, completionTokens: 0 };
        }

        const summaryResponse = await this._openAi.chat.completions.create({
            messages: [
                {
                    role: 'system',
                    content: this.summarySystemPrompt
                },
                {
                    role: 'user',
                    content: diff
                }
            ],
            temperature: this.modelTemperature,
            top_p: this.modelTop_p,
            model: ''
        });

        const tokenUsage = summaryResponse.usage;
        console.info(`Summary generation usage: ${JSON.stringify(tokenUsage)}`);

        return {
            summary: summaryResponse.choices[0].message.content ?? '',
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }

    public async PerformLineByLineReview(diff: string, summary: string, fileName: string): Promise<{ comments: { fileName: string, lineNumber: number, comment: string }[], promptTokens: number, completionTokens: number }> {
        // Create a clean prompt that includes the summary for context
        const userPrompt = `SUMMARY CONTEXT:
        ${summary}

        CODE DIFF TO REVIEW:
        ${diff}

        Based on the summary context above, provide line-by-line comments for specific issues found in the diff.`;

        if (this.doesMessageExceedTokenLimit(userPrompt + this.lineReviewSystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to perform line-by-line review for ${fileName} as it exceeds token limits.`);
            return { comments: [], promptTokens: 0, completionTokens: 0 };
        }

        const reviewResponse = await this._openAi.chat.completions.create({
            messages: [
                {
                    role: 'system',
                    content: this.lineReviewSystemPrompt
                },
                {
                    role: 'user',
                    content: userPrompt
                }
            ],
            temperature: this.modelTemperature,
            top_p: this.modelTop_p,
            model: ''
        });

        const tokenUsage = reviewResponse.usage;
        console.info(`Line-by-line review usage: ${JSON.stringify(tokenUsage)}`);

        // Parse the response to extract line numbers and comments
        let comments: { fileName: string, lineNumber: number, comment: string }[] = [];
        const responseContent = reviewResponse.choices[0].message.content ?? '';

        // Regex to match "Line X: comment" format
        const lineCommentRegex = /Line (\d+): (.+?)(?=\n|$)/g;
        let match;

        while ((match = lineCommentRegex.exec(responseContent)) !== null) {
            const lineNumber = parseInt(match[1]);
            const comment = match[2].trim();
            comments.push({
                fileName,
                lineNumber,
                comment
            });
        }

        return {
            comments,
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }

}

