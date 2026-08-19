import tl = require('azure-pipelines-task-lib/task');
import { encode } from 'gpt-tokenizer';
import { AzureOpenAI } from 'openai';
import { z } from 'zod';

// Type alias for file priority levels
type FilePriority = 'HIGH' | 'MEDIUM' | 'LOW';
type ReasoningEffort = 'low' | 'medium' | 'high';
type AdditionalPromptsInput = string | string[];

// Interface for file priority information
interface FilePriorityInfo {
    fileName: string;
    priority: FilePriority;
}

interface ParseErrorPayload {
    error: 'PARSE_ERROR';
    raw?: string;
}

const filePrioritySchema = z.object({
    fileName: z.string().min(1),
    priority: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    notes: z.string().optional()
});

const summaryResponseSchema = z.object({
    humanSummary: z.string().min(1),
    filePriorities: z.array(filePrioritySchema).default([])
});

const lineReviewResponseSchema = z.object({
    comments: z.array(z.object({
        startLine: z.number().int().positive(),
        endLine: z.number().int().positive(),
        comment: z.string().min(1)
    })).default([])
});

const followUpResponseSchema = z.object({
    acknowledgements: z.array(z.object({
        threadId: z.number().int(),
        message: z.string()
    })).default([]),
    resolvedThreadIds: z.array(z.number().int()).default([]),
    unresolvedThreadIds: z.array(z.number().int()).default([]),
    newComments: z.array(z.object({
        fileName: z.string().optional(),
        startLine: z.number().int(),
        endLine: z.number().int(),
        comment: z.string(),
        threadId: z.number().int().optional()
    })).default([])
});

const MAX_LINE_COMMENTS_PER_FILE = 2;
const MAX_FOLLOW_UP_NEW_COMMENTS_PER_FILE = 1;
const MAX_COMMENT_CHARACTERS = 500;
const FILE_PRIORITY_PATTERN = /\b(HIGH|MEDIUM|LOW)\b/i;

export class ChatCompletion {
    private readonly systemMessage: string = ''; // Initialize an empty system message
    private readonly baseReviewCriteria: string = ''; // Shared criteria for both summary and line review
    private readonly summarySystemPrompt: string = ''; // System prompt for summary generation
    private readonly lineReviewSystemPrompt: string = ''; // System prompt for line-by-line review
    private readonly diffFormatDescription: string = ''; // Shared description of the numbered diff format
    modelTemperature: number = 1.0; // Model Temperature
    modelTop_p: number = 1.0; // Model Top_p
    private readonly modelReasoningEffort?: ReasoningEffort;
    private readonly enableLineByLineReview: boolean;

    constructor(
        private readonly _openAi: AzureOpenAI, // OpenAI instance for generating text
        checkForBugs: boolean = false, // Flag to check for bugs in the code
        checkForPerformance: boolean = false, // Flag to check for performance issues
        checkForBestPractices: boolean = false, // Flag to check for adherence to best practices
        additionalPrompts: AdditionalPromptsInput = [], // Additional repo/team guidance to include
        private readonly _maxTokens: number = 16384, // Maximum tokens allowed for a request
        modelTop_p: number = 1.0, // Model Top_p
        modelTemperature: number = 1.0, // Model Temperature
        modelReasoningEffort?: ReasoningEffort, // Optional reasoning effort for supported models
        numberOfFilesToReview: number = 1, // Number of files in the pull request to review
        enableLineByLineReview: boolean = true
    ) {
        // Constructing the LLM params
        this.modelTop_p = modelTop_p;
        this.modelTemperature = modelTemperature;
        this.modelReasoningEffort = modelReasoningEffort;
        this.enableLineByLineReview = enableLineByLineReview;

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

        const additionalPromptText = Array.isArray(additionalPrompts)
            ? additionalPrompts.map(str => str.trim()).filter(Boolean).map(str => `- ${str}`).join('\n')
            : additionalPrompts.trim();

        // Create shared review criteria that both functions will use
    this.baseReviewCriteria = `Focus on the following areas:
    ${checkForBugs ? '- If there are any bugs, highlight them' : ''}
    ${checkForPerformance ? '- If there are major performance problems, highlight them' : ''}
    ${checkForBestPractices ? '- Provide details on missed use of best-practices' : ''}
    ${additionalPromptText ? `\nAdditional review guidance:\n${additionalPromptText}` : ''}
        
    Guidelines:
    - Do not highlight minor issues and nitpicks
    - Only provide instructions for improvements
    - If you have no specific instructions for a certain topic, then do not mention the topic at all`;

        const compactSummaryInstructions = enableLineByLineReview
            ? `Because detailed line-by-line review is enabled, keep the narrative summary compact and non-duplicative:
        - Limit the narrative portion to a short executive summary (roughly 2-5 bullets)
        - Focus on the highest-risk themes, overall intent, and notable deltas
        - Do not restate detailed issue descriptions that belong in inline comments
        - Prefer counts/status language like "2 concerns remain" or "1 new security issue" when possible`
            : `Provide a fuller review summary because line-by-line review may not be available.`;

        // Summary system prompt with shared diff format description
        this.summarySystemPrompt = `You are a code reviewer. Generate a concise summary of code changes in markdown format.
        Return JSON only with the following shape:
        {
          "humanSummary": "markdown summary to post",
          "filePriorities": [
            { "fileName": "src/foo.ts", "priority": "HIGH", "notes": "Critical bug risk" }
          ]
        }
        
        ${this.baseReviewCriteria}
        
        ${this.diffFormatDescription}

        ${compactSummaryInstructions}
        
    The humanSummary field should be markdown (never return the literal text NO_COMMENT):
        - Use bullet points if you have multiple comments
        - Use the code block syntax for larger code snippets but do not wrap the whole response in a code block
        - Use inline code syntax for smaller inline code snippets
        
        Include:
        - Main purpose of the changes
        - Key modifications made
        - Potential impact
    - Overall assessment based on the review criteria above
        
        If there are no issues or risks to call out, still provide a brief neutral summary of what changed (e.g., "No significant issues introduced; minor updates only").
        The filePriorities array must always be valid JSON. Use an empty array when there are no file priorities to provide.
        Each filePriorities item MUST be an object with fileName and priority fields. Never return plain strings inside filePriorities. If unsure, return an empty array.`;

        // Line-by-line review system prompt with JSON response format and shared diff description
        this.lineReviewSystemPrompt = `You are a code reviewer. Analyze the provided code diff and generate specific line-by-line comments for CRITICAL ISSUES ONLY.
        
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
        - Return AT MOST 2 comments for the entire file, ordered from highest impact to lowest impact
        - Each comment must be UNIQUE and SPECIFIC to the exact line
        - DO NOT repeat the same type of issue across multiple lines
        - If you identify a pattern (e.g., missing error handling), comment on the MOST CRITICAL instance only
        - Focus on the WORST or MOST IMPACTFUL issue per line
        - Avoid generic comments that could apply to multiple lines
        - Be concise and actionable - each comment should address a distinct problem
        - Do not turn one underlying problem into multiple comments
        
        ${this.diffFormatDescription}
        
        RESPONSE FORMAT: Return ONLY valid JSON (no markdown, no prose) with this structure:
        {
          "comments": [
            {
              "startLine": 42,
              "endLine": 42,
              "comment": "Description of the critical issue found on this line"
            },
            {
              "startLine": 30,
              "endLine": 50,
              "comment": "Description of issues affecting this block of code"
            }
          ]
        }
        
        For single-line comments, set startLine = endLine. For issues affecting multiple related lines (like enum definitions, related variable declarations, etc.), provide startLine and endLine to create a block comment.
        
        If no critical issues are found, return: {"comments": []}
        If you cannot comply with the JSON schema, return: {"error":"PARSE_ERROR","raw":"<reason>"}.
        
        Review the entire diff first, identify the most critical issues, then provide comments. Group related issues that affect the same logical code block into a single block comment when appropriate.`;

        // If there are multiple files, append specific instructions for file priority routing
        if (numberOfFilesToReview > 1) {
            this.summarySystemPrompt += `
        Populate filePriorities for the files that need routing attention. You may use wildcard patterns (for example "folder/*") when multiple files in the same directory have similar issues.
        
        Priority Guidelines:
        - HIGH: Security issues, critical bugs, core logic changes, performance problems, typos in critical code paths
        - MEDIUM: Business logic changes, API modifications, important configuration changes
        - LOW: Styling, documentation, minor config changes, test files, formatting

        NOTE: Files marked as HIGH priority will be automatically sent for detailed line-by-line review to provide specific, actionable feedback on critical issues.
        `;
        }
    }

    private buildUserContent(primaryLabel: string, primaryContent: string, reviewContext?: string): string {
        const trimmedContext = reviewContext?.trim();
        if (!trimmedContext) {
            return primaryContent;
        }

        return `REPOSITORY REVIEW CONTEXT:
${trimmedContext}

${primaryLabel}:
${primaryContent}`;
    }

    private doesMessageExceedTokenLimit(message: string, tokenLimit: number): boolean {
        let tokens = encode(message); // Encode the message to count tokens
        return tokens.length > tokenLimit; // Check if token count exceeds limit
    }

    private async createChatCompletion(
        messages: { role: 'system' | 'user'; content: string }[],
        options?: { jsonMode?: boolean }
    ) {
        const request: any = {
            messages,
            temperature: this.modelTemperature,
            top_p: this.modelTop_p,
            model: ''
        };

        if (this.modelReasoningEffort) {
            request.reasoning_effort = this.modelReasoningEffort;
        }

        if (options?.jsonMode) {
            request.response_format = { type: 'json_object' };
        }

        return this._openAi.chat.completions.create(request);
    }

    private parseJsonFromContent(content: string): any | null {
        const trimmed = content.trim();
        if (!trimmed) {
            return null;
        }

        // Direct JSON
        try {
            return JSON.parse(trimmed);
        } catch {
            // continue
        }

        // JSON fenced code block
        const fencedMatch = trimmed.match(/```json\s*([\s\S]*?)```/i) || trimmed.match(/```\s*([\s\S]*?)```/i);
        if (fencedMatch?.[1]) {
            try {
                return JSON.parse(fencedMatch[1].trim());
            } catch {
                // continue
            }
        }

        return null;
    }

    private buildSafeSummaryFallback(content: string, fallbackMessage: string): string {
        const trimmed = content.trim();
        if (!trimmed) {
            return fallbackMessage;
        }

        // Do not leak raw JSON/object payloads into visible PR summaries.
        if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('```')) {
            return fallbackMessage;
        }

        return trimmed;
    }

    private parseLegacyLineComments(responseContent: string, fileName: string): { fileName: string, startLine: number, endLine: number, comment: string }[] {
        const comments: { fileName: string, startLine: number, endLine: number, comment: string }[] = [];
        const lineCommentRegex = /Line (\d+): (.+?)(?=\n|$)/g;
        let match;

        while ((match = lineCommentRegex.exec(responseContent)) !== null) {
            const lineNumber = parseInt(match[1], 10);
            const comment = match[2].trim();
            comments.push({
                fileName,
                startLine: lineNumber,
                endLine: lineNumber,
                comment
            });
        }

        return comments;
    }

    private trimComment(comment: string, maxLength: number = MAX_COMMENT_CHARACTERS): string {
        const normalized = comment.replace(/\s+/g, ' ').trim();
        if (normalized.length <= maxLength) {
            return normalized;
        }

        return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
    }

    private normalizeSummaryPayload(parsed: any): { humanSummary: string; filePriorities: Array<{ fileName: string; priority: FilePriority; notes?: string }> } | null {
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }

        const humanSummary = typeof parsed.humanSummary === 'string' ? parsed.humanSummary.trim() : '';
        if (!humanSummary) {
            return null;
        }

        const normalizedPriorities: Array<{ fileName: string; priority: FilePriority; notes?: string }> = [];
        const rawPriorities = Array.isArray(parsed.filePriorities) ? parsed.filePriorities : [];

        for (const item of rawPriorities) {
            if (item && typeof item === 'object') {
                const validated = filePrioritySchema.safeParse(item);
                if (validated.success) {
                    normalizedPriorities.push(validated.data);
                }
                continue;
            }

            if (typeof item === 'string') {
                const trimmed = item.trim();
                if (!trimmed) {
                    continue;
                }

                const priorityMatch = trimmed.match(FILE_PRIORITY_PATTERN);
                if (!priorityMatch) {
                    continue;
                }

                const inferredPriority = priorityMatch[1].toUpperCase() as FilePriority;
                const fileName = trimmed
                    .replace(FILE_PRIORITY_PATTERN, '')
                    .replace(/^[\s:,-]+|[\s:,-]+$/g, '');

                if (fileName) {
                    normalizedPriorities.push({
                        fileName,
                        priority: inferredPriority
                    });
                }
            }
        }

        return {
            humanSummary,
            filePriorities: normalizedPriorities
        };
    }

    private async repairSummaryPayload(content: string): Promise<any | null> {
        const trimmed = content.trim();
        if (!trimmed) {
            return null;
        }

        const response = await this.createChatCompletion([
            {
                role: 'system',
                content: `You repair malformed JSON from another model step.
Return JSON only with this exact shape:
{
  "humanSummary": "markdown summary to post",
  "filePriorities": [
    { "fileName": "src/foo.ts", "priority": "HIGH", "notes": "optional" }
  ]
}

Rules:
- Preserve the original humanSummary meaning as closely as possible.
- filePriorities items must be objects, never strings.
- Allowed priority values: HIGH, MEDIUM, LOW.
- If file priorities are unclear or malformed, return an empty array.
- Do not invent new issues beyond the provided content.`
            },
            {
                role: 'user',
                content: `Repair this malformed summary payload into the required JSON shape:\n${trimmed}`
            }
        ], { jsonMode: true });

        return this.parseJsonFromContent(response.choices[0].message.content ?? '');
    }

    private async parseSummaryResponse(
        content: string,
        validationLabel: string
    ): Promise<{ summary: string; filePriorities: FilePriorityInfo[] } | null> {
        const parsed = this.parseJsonFromContent(content);
        const normalized = this.normalizeSummaryPayload(parsed);
        const validated = summaryResponseSchema.safeParse(normalized);
        if (validated.success) {
            return {
                summary: validated.data.humanSummary,
                filePriorities: validated.data.filePriorities
            };
        }

        tl.warning(`${validationLabel}: ${validated.error.message}`);

        if (!normalized) {
            const repaired = await this.repairSummaryPayload(content);
            const repairedNormalized = this.normalizeSummaryPayload(repaired);
            const repairedValidated = summaryResponseSchema.safeParse(repairedNormalized);
            if (repairedValidated.success) {
                console.info(`${validationLabel}: repaired malformed summary payload successfully.`);
                return {
                    summary: repairedValidated.data.humanSummary,
                    filePriorities: repairedValidated.data.filePriorities
                };
            }
        }

        return null;
    }

    public async GenerateSummary(diff: string, fileName: string, reviewContext?: string): Promise<{ summary: string, filePriorities: FilePriorityInfo[], promptTokens: number, completionTokens: number }> {
        const userContent = this.buildUserContent('NUMBERED DIFF', diff, reviewContext);
        // Check token limits before processing
        if (this.doesMessageExceedTokenLimit(userContent + this.summarySystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to generate summary for ${fileName} as it exceeds token limits.`);
            return { summary: '', filePriorities: [], promptTokens: 0, completionTokens: 0 };
        }

        const summaryResponse = await this.createChatCompletion([
            {
                role: 'system',
                content: this.summarySystemPrompt
            },
            {
                role: 'user',
                content: userContent
            }
        ], { jsonMode: true });

        const tokenUsage = summaryResponse.usage;
        console.info(`Summary generation usage: ${JSON.stringify(tokenUsage)}`);
        const content = summaryResponse.choices[0].message.content ?? '';
        const parsedSummary = await this.parseSummaryResponse(content, `Summary response failed schema validation for ${fileName}`);
        if (!parsedSummary) {
            return {
                summary: this.buildSafeSummaryFallback(content, 'Review completed, but the summary could not be formatted safely.'),
                filePriorities: [],
                promptTokens: tokenUsage?.prompt_tokens ?? 0,
                completionTokens: tokenUsage?.completion_tokens ?? 0
            };
        }

        return {
            summary: parsedSummary.summary,
            filePriorities: parsedSummary.filePriorities,
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }

    /**
     * Generates a concise summary focusing on changes since the previous iteration,
     * optionally leveraging the previous AI summary as context.
     */
    public async GenerateIncrementalSummary(
        incrementalDiff: string,
        previousSummary: string | null,
        label: string = 'Changes Since Last Iteration',
        reviewContext?: string
    ): Promise<{ summary: string, filePriorities: FilePriorityInfo[], promptTokens: number, completionTokens: number }> {
        const incrementalSummaryInstructions = this.enableLineByLineReview
            ? `Because detailed line-by-line review is enabled, keep the follow-up summary very short and focused on deltas:
        - Prefer a compact executive summary (roughly 2-5 bullets)
        - Mention what was fixed, what remains, and any genuinely new concerns
        - Do not restate detailed issue descriptions that belong in inline comments`
            : `Because detailed line-by-line review is disabled, provide a slightly fuller follow-up summary that still focuses on deltas.`;

        const incrementalSystemPrompt = `You are a code reviewer providing a FOLLOW-UP summary for incremental changes only.
        Return JSON only with the following shape:
        {
          "humanSummary": "markdown summary to post",
          "filePriorities": []
        }

        Goal:
        - Summarize only what changed since the previous iteration.
        - If prior issues appear addressed, briefly acknowledge that in the summary.
        - Highlight newly introduced risks, regressions, or remaining concerns.

        ${this.baseReviewCriteria}

        ${this.diffFormatDescription}

        ${incrementalSummaryInstructions}

        Response should be concise markdown with headings and bullet points. Keep it focused on deltas.
        Important: Never return the literal text NO_COMMENT. If there are no new concerns, write a short note like "No new concerns; changes look good" and briefly summarize the delta.
        Each filePriorities item MUST be an object with fileName and priority fields. Never return plain strings inside filePriorities. If unsure, return an empty array.`;

        const incrementalContent = `PREVIOUS AI SUMMARY (if any):\n${previousSummary ?? '(none)'}\n\nINCREMENTAL NUMBERED DIFF (${label}):\n${incrementalDiff}`;
        const userContent = this.buildUserContent('FOLLOW-UP INPUT', incrementalContent, reviewContext);

        if (this.doesMessageExceedTokenLimit(userContent + incrementalSystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to generate incremental summary as it exceeds token limits.`);
            return { summary: '', filePriorities: [], promptTokens: 0, completionTokens: 0 };
        }

        const response = await this.createChatCompletion([
            { role: 'system', content: incrementalSystemPrompt },
            { role: 'user', content: userContent }
        ], { jsonMode: true });

        const tokenUsage = response.usage;
        console.info(`Incremental summary usage: ${JSON.stringify(tokenUsage)}`);
        const content = response.choices[0].message.content ?? '';
        const parsedSummary = await this.parseSummaryResponse(content, 'Incremental summary response failed schema validation');
        if (!parsedSummary) {
            return {
                summary: this.buildSafeSummaryFallback(content, 'Incremental review completed, but the summary could not be formatted safely.'),
                filePriorities: [],
                promptTokens: tokenUsage?.prompt_tokens ?? 0,
                completionTokens: tokenUsage?.completion_tokens ?? 0
            };
        }

        return {
            summary: parsedSummary.summary,
            filePriorities: parsedSummary.filePriorities,
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }

    public async PerformLineByLineReview(diff: string, fileName: string, reviewContext?: string): Promise<{ comments: { fileName: string, startLine: number, endLine: number, comment: string }[], promptTokens: number, completionTokens: number }> {
        const userContent = this.buildUserContent(`NUMBERED DIFF for ${fileName}`, diff, reviewContext);
        // Check token limits before processing
        if (this.doesMessageExceedTokenLimit(userContent + this.lineReviewSystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to perform line-by-line review for ${fileName} as it exceeds token limits.`);
            return { comments: [], promptTokens: 0, completionTokens: 0 };
        }

        const reviewResponse = await this.createChatCompletion([
            {
                role: 'system',
                content: this.lineReviewSystemPrompt
            },
            {
                role: 'user',
                content: userContent
            }
        ], { jsonMode: true });

        const tokenUsage = reviewResponse.usage;
        console.info(`Line-by-line review usage: ${JSON.stringify(tokenUsage)}`);

        // Parse the response to extract line numbers and comments
        let comments: { fileName: string, startLine: number, endLine: number, comment: string }[] = [];
        const responseContent = reviewResponse.choices[0].message.content ?? '';

        try {
            const jsonResponse = this.parseJsonFromContent(responseContent);
            if (jsonResponse && (jsonResponse as ParseErrorPayload).error === 'PARSE_ERROR') {
                tl.warning(`Model returned PARSE_ERROR for line review (${fileName}): ${(jsonResponse as ParseErrorPayload).raw ?? 'no details'}`);
                comments = [];
            } else if (!jsonResponse) {
                comments = this.parseLegacyLineComments(responseContent, fileName);
            } else {
                const validated = lineReviewResponseSchema.safeParse(jsonResponse);
                if (validated.success) {
                    comments = validated.data.comments.map((item) => ({
                        fileName,
                        startLine: item.startLine,
                        endLine: item.endLine,
                        comment: item.comment
                    }));
                } else {
                    comments = [];
                }
            }
        } catch (jsonError) {
            // Fallback to regex parsing if JSON parsing fails
            console.warn(`JSON parsing failed for ${fileName}, falling back to regex parsing: ${jsonError}`);
            comments = this.parseLegacyLineComments(responseContent, fileName);
        }

        // Consolidate multiple comments for the same line number and keep only the top few issues.
        const consolidatedComments = this.consolidateLineComments(comments)
            .slice(0, MAX_LINE_COMMENTS_PER_FILE)
            .map((comment) => ({
                ...comment,
                comment: this.trimComment(comment.comment)
            }));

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
    private consolidateLineComments(comments: { fileName: string, startLine: number, endLine: number, comment: string }[]): { fileName: string, startLine: number, endLine: number, comment: string }[] {
        if (comments.length === 0) return [];

        // Group comments by their line range while preserving the model's original importance ordering.
        const lineRangeCommentsMap = new Map<string, string[]>();
        const firstCommentForRange = new Map<string, { fileName: string, startLine: number, endLine: number }>();
        comments.forEach(comment => {
            const rangeKey = `${comment.startLine}-${comment.endLine}`;
            if (!lineRangeCommentsMap.has(rangeKey)) {
                lineRangeCommentsMap.set(rangeKey, []);
                firstCommentForRange.set(rangeKey, {
                    fileName: comment.fileName,
                    startLine: comment.startLine,
                    endLine: comment.endLine
                });
            }
            lineRangeCommentsMap.get(rangeKey)!.push(comment.comment);
        });

        // Consolidate multiple comments for each line range
        const consolidatedComments: { fileName: string, startLine: number, endLine: number, comment: string }[] = [];
        
        lineRangeCommentsMap.forEach((commentsForRange, rangeKey) => {
            const rangeInfo = firstCommentForRange.get(rangeKey)!;
            
            if (commentsForRange.length === 1) {
                // Single comment - use as is
                consolidatedComments.push({
                    fileName: rangeInfo.fileName,
                    startLine: rangeInfo.startLine,
                    endLine: rangeInfo.endLine,
                    comment: commentsForRange[0]
                });
            } else {
                // Multiple comments - consolidate with bullet points
                const consolidatedComment = commentsForRange
                    .map(comment => `• ${comment}`)
                    .join('\n');
                
                consolidatedComments.push({
                    fileName: rangeInfo.fileName,
                    startLine: rangeInfo.startLine,
                    endLine: rangeInfo.endLine,
                    comment: consolidatedComment
                });
            }
        });

        console.info(`Consolidated ${comments.length} comments into ${consolidatedComments.length} final comments`);
        return consolidatedComments;
    }

    /**
     * Extracts file priority information from the AI-generated summary markdown table.
     * Parses the table format: | File Name | Priority | Comments |
     * @param summary The AI-generated summary containing the markdown table
     * @returns Array of file priority information
     */
    public extractFilePriorities(summary: string): FilePriorityInfo[] {
        const filePriorities: FilePriorityInfo[] = [];
        
        try {
            const parsed = this.parseJsonFromContent(summary);
            if (parsed?.filePriorities && Array.isArray(parsed.filePriorities)) {
                for (const item of parsed.filePriorities) {
                    const fileName = String(item?.fileName || '').trim();
                    const priority = String(item?.priority || '').toUpperCase();
                    if (fileName && this.isValidPriority(priority)) {
                        filePriorities.push({ fileName, priority });
                    }
                }

                if (filePriorities.length > 0) {
                    console.info(`Extracted ${filePriorities.length} file priorities from summary JSON block`);
                    return filePriorities;
                }
            }

            const tableRows = this.findTableRows(summary);
            
            for (const row of tableRows) {
                const priorityInfo = this.parseTableRow(row);
                if (priorityInfo) {
                    filePriorities.push(priorityInfo);
                    console.info(`Extracted priority: ${priorityInfo.fileName} -> ${priorityInfo.priority}`);
                }
            }
            
        } catch (error) {
            console.error(`Error parsing file priorities from summary: ${error}`);
        }
        
        console.info(`Extracted ${filePriorities.length} file priorities from summary`);
        return filePriorities;
    }

    /**
     * Finds table rows in the summary that contain file priority information
     */
    private findTableRows(summary: string): string[] {
        const lines = summary.split('\n');
        
        // Find the table by looking for the header pattern
        let tableStartIndex = -1;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line.includes('File Name') && line.includes('Priority') && line.includes('Comments')) {
                tableStartIndex = i;
                break;
            }
        }
        
        if (tableStartIndex === -1) {
            console.warn('No priority table found in summary');
            return [];
        }
        
        // Skip the header row and separator row, collect data rows
        const dataRows: string[] = [];
        for (let i = tableStartIndex + 2; i < lines.length; i++) {
            const line = lines[i].trim();
            
            // Stop if we hit an empty line or non-table content
            if (!line || !line.startsWith('|') || !line.endsWith('|')) {
                break;
            }
            
            dataRows.push(line);
        }
        
        return dataRows;
    }

    /**
     * Parses a single table row to extract file priority information
     */
    private parseTableRow(row: string): FilePriorityInfo | null {
        const columns = row.split('|').map(col => col.trim()).filter(col => col !== '');
        
        if (columns.length < 3) {
            return null;
        }
        
        let fileName = columns[0].trim();
        const priority = columns[1].trim().toUpperCase();
        
        // Extract file name from backticks if present
        const backtickRegex = /`([^`]+)`/;
        const backtickMatch = backtickRegex.exec(fileName);
        if (backtickMatch) {
            fileName = backtickMatch[1];
        }
        
        // Validate priority and file name
        if (fileName && this.isValidPriority(priority)) {
            return {
                fileName,
                priority
            };
        }
        
        console.warn(`Invalid table row format or priority: "${row}"`);
        return null;
    }

    /**
     * Validates if a string is a valid priority level
     */
    private isValidPriority(priority: string): priority is FilePriority {
        return priority === 'HIGH' || priority === 'MEDIUM' || priority === 'LOW';
    }

    /**
     * Matches a file path against a pattern that may contain wildcards
     * @param filePath The actual file path to match
     * @param pattern The pattern which may contain wildcards (e.g., "workload/gpc-us/keyvault/*")
     * @returns true if the file path matches the pattern
     */
    public matchesWildcardPattern(filePath: string, pattern: string): boolean {
        // If no wildcard, do exact match
        if (!pattern.includes('*')) {
            return filePath === pattern;
        }
        
        // Handle different wildcard patterns
        let regexPattern: string;
        
        if (pattern.endsWith('/*')) {
            // Pattern like "workload/gpc-us/*" should match "workload/gpc-us/anything"
            regexPattern = pattern.replace(/\/\*$/, '/.*');
        } else if (pattern.includes('/*/')) {
            // Pattern like "workload/gpc-us/*/ingress.yaml" should match "workload/gpc-us/anything/ingress.yaml"
            regexPattern = pattern.replace(/\/\*\//g, '/[^/]+/');
        } else {
            // Other patterns - replace * with [^/]* to match within directory names only
            regexPattern = pattern.replace(/\*/g, '[^/]*');
        }
        
        // Escape other special regex characters
        regexPattern = regexPattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
        
        // Restore the regex patterns we want to keep
        regexPattern = regexPattern
            .replace(/\\\[\\\^\/\\\]\\\+/g, '[^/]+')  // Restore [^/]+
            .replace(/\\\[\\\^\/\\\]\\\*/g, '[^/]*')  // Restore [^/]*
            .replace(/\\\.\\\*/g, '.*');              // Restore .*
        
        const regex = new RegExp(`^${regexPattern}$`);
        console.info(`Matching "${filePath}" against pattern "${pattern}" (regex: ${regexPattern})`);
        const matches = regex.test(filePath);
        console.info(`Match result: ${matches}`);
        return matches;
    }

    /**
     * Finds the priority for a given file path, supporting wildcard matching
     * @param filePath The file path to find priority for
     * @param filePriorities Array of file priority information that may contain wildcards
     * @returns The priority level or null if not found
     */
    public findFilePriority(filePath: string, filePriorities: FilePriorityInfo[]): FilePriority | null {
        // First try exact match
        const exactMatch = filePriorities.find(fp => fp.fileName === filePath);
        if (exactMatch) {
            return exactMatch.priority;
        }
        
        // Then try wildcard matches
        const wildcardMatch = filePriorities.find(fp => 
            fp.fileName.includes('*') && this.matchesWildcardPattern(filePath, fp.fileName)
        );
        
        if (wildcardMatch) {
            console.info(`File "${filePath}" matched wildcard pattern "${wildcardMatch.fileName}" with priority ${wildcardMatch.priority}`);
            return wildcardMatch.priority;
        }
        
        return null;
    }

    /**
     * Performs a follow-up review by comparing previous AI feedback threads with the latest diff for a file.
     * Returns acknowledgements and which threads are resolved/unresolved, plus any new comments to add.
     */
    public async PerformFollowUpReview(
        previousThreads: { threadId: number; startLine?: number; endLine?: number; comments: string[] }[],
        numberedDiffText: string,
        fileName: string,
        reviewContext?: string
    ): Promise<{
        acknowledgements: { threadId: number; message: string }[];
        resolvedThreadIds: number[];
        unresolvedThreadIds: number[];
        newComments: { fileName: string; startLine: number; endLine: number; comment: string; threadId?: number }[];
        promptTokens: number;
        completionTokens: number;
    }> {
        // Quick token guard
        const followUpSystemPrompt = `You are a code reviewer performing a FOLLOW-UP review.
        Goal:
        - Evaluate the latest diff against each prior AI review thread (with threadId and line range).
        - Decide per thread whether the issue appears resolved or still remains.
        - For threads that appear resolved: produce a short, positive acknowledgement message and mark them as resolved (do not produce replies for unresolved threads).
        - If an existing thread is still relevant but the latest change warrants refined guidance, return that guidance in newComments and include the existing threadId so it can be posted as a reply on the same thread.
        - If there are genuinely NEW problems not covered by existing threads, return them as newComments with precise line ranges and omit threadId.

        Acceptance policy: once the original material risk a thread flagged has been adequately
        addressed, and the fix does not introduce another independently material issue, accept
        the fix -- acknowledge and resolve it, and do not keep raising further comments in that
        area. A newComments entry without a threadId must be an issue at least as material as
        the kind of thing that gets flagged in the first place, not a nitpick found while the
        file happened to be open for review again.

        ${this.baseReviewCriteria}

        ${this.diffFormatDescription}

        RESPONSE FORMAT (JSON only):
        {
          "acknowledgements": [ { "threadId": 123, "message": "One-line acknowledgement" } ],
          "resolvedThreadIds": [123],
          "unresolvedThreadIds": [124, 125],
          "newComments": [
            { "threadId": 124, "startLine": 10, "endLine": 12, "comment": "Refined guidance for the same thread", "fileName": "${fileName}" },
            { "startLine": 20, "endLine": 22, "comment": "New issue details", "fileName": "${fileName}" }
          ]
        }

        Rules:
        - Only acknowledge threads that appear fixed. Do not generate replies for unresolved threads.
        - Do not duplicate prior comments.
        - Return AT MOST 1 newComments item for the file, and only if it is materially important.
        - If a comment is a continuation/refinement of an existing unresolved thread, include that threadId in newComments instead of creating a separate issue.
        - Only omit threadId when the problem is genuinely new and not covered by any previous thread.
        - Keep acknowledgement messages concise (max 1 sentence).
        - Keep any reply/new comment concise (max 2 short paragraphs, no long enumerated lists).
        - If you cannot comply with JSON schema, return: {"error":"PARSE_ERROR","raw":"<reason>"}.
        `;

        const priorThreadsJson = JSON.stringify(previousThreads, null, 2);
        const followUpInput = `PRIOR AI THREADS (JSON):\n${priorThreadsJson}\n\nLATEST NUMBERED DIFF for ${fileName}:\n${numberedDiffText}`;
        const userContent = this.buildUserContent('FOLLOW-UP INPUT', followUpInput, reviewContext);

        if (this.doesMessageExceedTokenLimit(userContent + followUpSystemPrompt, this._maxTokens)) {
            tl.warning(`Unable to perform follow-up review for ${fileName} as it exceeds token limits.`);
            return { acknowledgements: [], resolvedThreadIds: [], unresolvedThreadIds: [], newComments: [], promptTokens: 0, completionTokens: 0 };
        }

        const response = await this.createChatCompletion([
            { role: 'system', content: followUpSystemPrompt },
            { role: 'user', content: userContent }
        ], { jsonMode: true });

        const tokenUsage = response.usage;
        const content = response.choices[0].message.content ?? '';

        let acknowledgements: { threadId: number; message: string }[] = [];
        let resolvedThreadIds: number[] = [];
        let unresolvedThreadIds: number[] = [];
        let newComments: { fileName: string; startLine: number; endLine: number; comment: string; threadId?: number }[] = [];

        try {
            const parsed = this.parseJsonFromContent(content);
            if (parsed && (parsed as ParseErrorPayload).error === 'PARSE_ERROR') {
                tl.warning(`Model returned PARSE_ERROR for follow-up (${fileName}): ${(parsed as ParseErrorPayload).raw ?? 'no details'}`);
            } else {
                const validated = followUpResponseSchema.safeParse(parsed);
                if (validated.success) {
                    acknowledgements = validated.data.acknowledgements;
                    resolvedThreadIds = validated.data.resolvedThreadIds;
                    unresolvedThreadIds = validated.data.unresolvedThreadIds;
                    newComments = validated.data.newComments
                        .slice(0, MAX_FOLLOW_UP_NEW_COMMENTS_PER_FILE)
                        .map((c) => ({
                            fileName: c.fileName || fileName,
                            startLine: c.startLine,
                            endLine: c.endLine,
                            comment: this.trimComment(c.comment),
                            threadId: c.threadId
                        }));
                } else {
                    tl.warning(`Follow-up response for ${fileName} failed schema validation. Raw content: ${content}`);
                }
            }
        } catch (e) {
            tl.warning(`Failed to parse follow-up JSON for ${fileName}. Raw content: ${content}. Error: ${e}`);
        }

        return {
            acknowledgements,
            resolvedThreadIds,
            unresolvedThreadIds,
            newComments,
            promptTokens: tokenUsage?.prompt_tokens ?? 0,
            completionTokens: tokenUsage?.completion_tokens ?? 0
        };
    }
}
