import tl = require('azure-pipelines-task-lib/task');
import { encode } from 'gpt-tokenizer';
import { AzureOpenAI } from 'openai';

export class ChatCompletion {
    private readonly systemMessage: string = ''; // Initialize an empty system message
    private readonly baseReviewCriteria: string = ''; // Shared criteria for both summary and line review
    private readonly summarySystemPrompt: string = ''; // System prompt for summary generation
    private readonly lineReviewSystemPrompt: string = ''; // System prompt for line-by-line review
    private readonly diffFormatDescription: string = ''; // Shared description of the numbered diff format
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

        // Shared description of the enhanced numbered diff format
        this.diffFormatDescription = `The diff input is formatted with precise line numbers from the new file version:

        Format explanation:
        - Numbers at the start are the exact line numbers from the new version of the file
        - Lines with '+' are additions (new code)
        - Lines with '-' are deletions (removed code)  
        - Lines with spaces are context/unchanged lines
        - Example format:
          41   const threshold = 10;
          42 - if (value > 10) {
          42 + if (value > threshold) {
          43 + console.log("Too high");
          44   return value;
        
        This format provides exact line numbers for precise commenting and analysis.`;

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

        // Summary system prompt with shared diff format description
        this.summarySystemPrompt = `You are a code reviewer. Generate a concise summary of code changes in markdown format.
        
        ${this.baseReviewCriteria}
        
        ${this.diffFormatDescription}
        
        The response should be in markdown format:
        - Use bullet points if you have multiple comments. Utilize emojis to make your comments more engaging
        - Use the code block syntax for larger code snippets but do not wrap the whole response in a code block
        - Use inline code syntax for smaller inline code snippets
        
        Include:
        - Main purpose of the changes
        - Key modifications made
        - Potential impact
        - Overall assessment based on the review criteria above`;

        // Line-by-line review system prompt with JSON response format and shared diff description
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
        
        CRITICAL GUIDELINES FOR COMMENTS:
        - Each comment must be UNIQUE and SPECIFIC to the exact line
        - DO NOT repeat the same type of issue across multiple lines
        - If you identify a pattern (e.g., missing error handling), comment on the MOST CRITICAL instance only
        - Focus on the WORST or MOST IMPACTFUL issue per line
        - Avoid generic comments that could apply to multiple lines
        - Be concise and actionable - each comment should address a distinct problem
        
        ${this.diffFormatDescription}
        
        RESPONSE FORMAT: Return your response as a JSON object with this structure:
        {
          "comments": [
            {
              "lineNumber": 42,
              "comment": "Description of the critical issue found on this line"
            }
          ]
        }
        
        If no critical issues are found, return: {"comments": []}
        
        Review the entire diff first, identify the most critical issues, then provide ONE unique comment per line that needs attention. Avoid repetitive comments about the same type of issue.`;

        // If there are multiple files, append specific instructions for tabulated comments
        if (numberOfFilesToReview > 1) {
            this.summarySystemPrompt += `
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

        try {
            // Try to parse as JSON first
            const jsonResponse = JSON.parse(responseContent);
            if (jsonResponse.comments && Array.isArray(jsonResponse.comments)) {
                comments = jsonResponse.comments.map((item: any) => ({
                    fileName,
                    lineNumber: parseInt(item.lineNumber),
                    comment: item.comment
                }));
            }
        } catch (jsonError) {
            // Fallback to regex parsing if JSON parsing fails
            console.warn(`JSON parsing failed for ${fileName}, falling back to regex parsing: ${jsonError}`);
            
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
        }

        // Consolidate multiple comments for the same line number
        const consolidatedComments = this.consolidateLineComments(comments);

        return {
            comments: consolidatedComments,
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }

    /**
     * Consolidates multiple comments for the same line number into a single comment
     * @param comments Array of comments that may have duplicates for the same line
     * @returns Array of consolidated comments with one comment per line
     */
    private consolidateLineComments(comments: { fileName: string, lineNumber: number, comment: string }[]): { fileName: string, lineNumber: number, comment: string }[] {
        const lineCommentsMap = new Map<number, string[]>();
        
        // Group comments by line number
        comments.forEach(comment => {
            if (!lineCommentsMap.has(comment.lineNumber)) {
                lineCommentsMap.set(comment.lineNumber, []);
            }
            lineCommentsMap.get(comment.lineNumber)!.push(comment.comment);
        });

        // Consolidate multiple comments for each line
        const consolidatedComments: { fileName: string, lineNumber: number, comment: string }[] = [];
        
        lineCommentsMap.forEach((commentsForLine, lineNumber) => {
            if (commentsForLine.length === 1) {
                // Single comment - use as is
                consolidatedComments.push({
                    fileName: comments[0].fileName,
                    lineNumber,
                    comment: commentsForLine[0]
                });
            } else {
                // Multiple comments - consolidate with bullet points
                const consolidatedComment = commentsForLine
                    .map((comment, index) => `• ${comment}`)
                    .join('\n');
                
                consolidatedComments.push({
                    fileName: comments[0].fileName,
                    lineNumber,
                    comment: consolidatedComment
                });
            }
        });

        console.info(`Consolidated ${comments.length} comments into ${consolidatedComments.length} line comments`);
        return consolidatedComments;
    }

}

