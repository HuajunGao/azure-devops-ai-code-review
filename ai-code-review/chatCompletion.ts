import tl = require('azure-pipelines-task-lib/task');
import { encode } from 'gpt-tokenizer';
import OpenAI, { AzureOpenAI } from 'openai';

export class ChatCompletion {
    private readonly systemMessage: string = ''; // Initialize an empty system message
    modelTemperature: number = 1.0; // Model Temperature
    modelTop_p: number = 1.0; // Model Top_p

    constructor(
        private _openAi: AzureOpenAI, // OpenAI instance for generating text
        checkForBugs: boolean = false, // Flag to check for bugs in the code
        checkForPerformance: boolean = false, // Flag to check for performance issues
        checkForBestPractices: boolean = false, // Flag to check for adherence to best practices
        additionalPrompts: string[] = [], // Array for any additional prompts to include
        private _maxTokens: number = 16384, // Maximum tokens allowed for a request
        modelTop_p: number = 1.0, // Model Top_p
        modelTemperature: number = 1.0, // Model Temperature
        numberOfFilesToReview: number = 1 // Number of files in the pull request to review
    ) {
        // Constructing the LLM params
        this.modelTop_p = modelTop_p;
        this.modelTemperature = modelTemperature;

        // Constructing the system message for code review instructions
        this.systemMessage = `Your task is to act as a code reviewer of a Pull Request:
        ${numberOfFilesToReview > 1 ? '- Generate high-level summary and a technical walkthrough of all pull request changes' : null}
        ${checkForBugs ? '- If there are any bugs, highlight them.' : null}
        ${checkForPerformance ? '- If there are major performance problems, highlight them.' : null}
        ${checkForBestPractices ? '- Provide details on missed use of best-practices.' : null}
        ${additionalPrompts.length > 0 ? additionalPrompts.map(str => `- ${str}`).join('\n') : null}
        - Do not highlight minor issues and nitpicks.
        - Only provide instructions for improvements.
        - If you have no specific instructions for a certain topic, then do not mention the topic at all.
        - If you have no instructions for code then respond with NO_COMMENT only, otherwise provide your instructions.
    
        You are provided with the code changes (diffs) in a unidiff format.
        
        The response should be in markdown format:
        - Use bullet points if you have multiple comments. Utilize emojis to make your comments more engaging.
        - Use the code block syntax for larger code snippets but do not wrap the whole response in a code block
        - Use inline code syntax for smaller inline code snippets
`
        // If there are multiple files, append specific instructions for tabulated comments
        if (numberOfFilesToReview > 1) {
            this.systemMessage += `
        Create table that lists the files and their respective comments. For example:

        Summary of changes: ...

        Feedback on files:
        | File Name | Comments |
        | --- | --- |
        | file1.cs | - comment1 |
        | file2.js | - comment2<br>- comment3 |
        | file3.py | No comments |
        | styles.css | - comment4 |
`}
    }

    public async PerformCodeReview(diff: string, fileName: string):
        Promise<{ response: string, promptTokens: number, completionTokens: number }> {

        // Check if the combined message exceeds the allowed token limit
        if (!this.doesMessageExceedTokenLimit(diff + this.systemMessage, this._maxTokens)) {
            // Create a chat completion request to the OpenAI service
            let openAi = await this._openAi.chat.completions.create({
                messages: [
                    {
                        role: 'system',
                        content: this.systemMessage // System message with instructions
                    },
                    {
                        role: 'user',
                        content: diff // User's input (the diff of the code changes)
                    },
                ],
                temperature: this.modelTemperature,
                top_p: this.modelTop_p,
                model: '' // Specify the model to use (currently left as an empty string)
            });

            let response = openAi.choices; // Get the response from OpenAI
            const tokenUsage = openAi.usage; // Token usage information from the response
            const tokenUsageString = JSON.stringify(tokenUsage); // Convert token usage info to string for logging
            console.info(`Usage: ${tokenUsageString}`); // Log token usage info

            // If there is a valid response, return it along with token counts
            if (response.length > 0) {
                return {
                    response: response[0].message.content!, // Content of the response
                    promptTokens: tokenUsage!.prompt_tokens, // Number of prompt tokens used
                    completionTokens: tokenUsage!.completion_tokens, // Number of completion tokens used
                };
            }
        }

        // Log a warning if the diff exceeds token limits
        tl.warning(`Unable to process diff for ${fileName} as it exceeds token limits.`)
        return { response: '', promptTokens: 0, completionTokens: 0 }; // Return empty response and token counts
    }

    private doesMessageExceedTokenLimit(message: string, tokenLimit: number): boolean {
        let tokens = encode(message); // Encode the message to count tokens
        return tokens.length > tokenLimit; // Check if token count exceeds limit
    }

}

