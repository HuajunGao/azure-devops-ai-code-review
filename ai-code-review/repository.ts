import * as tl from "azure-pipelines-task-lib/task";
import { SimpleGit, SimpleGitOptions, simpleGit } from "simple-git";
import binaryExtensions from "./binaryExtensions";

/**
 * The Repository class provides a wrapper around the SimpleGit library to facilitate
 * interaction with a Git repository within the context of Azure DevOps pipelines.
 *
 * It offers methods to fetch changes from the repository, retrieve a list of changed files,
 * and obtain diffs for specific files. The class is initialized with appropriate Git options
 * derived from the Azure DevOps environment variables, allowing for seamless operations
 * within the pipeline context.
 *
 * Methods:
 * - GetChangedFiles(fileExtensions: string | undefined, filesToExclude: string | undefined):
 *   Returns a promise that resolves to an array of file paths which have changed in the
 *   target branch based on specified include and exclude file criteria.
 *
 * - GetDiff(fileName: string):
 *   Returns a promise that resolves to the diff of the specified file compared to the
 *   target branch.
 *
 * - GetTargetBranch():
 *   Retrieves the name of the target branch for pull requests, ensuring consistency across
 *   Git operations.
 *
 * Note: The class uses Azure DevOps environment variables to configure access to the Git
 * repository and to perform necessary operations.
 */

export class Repository {

    private gitOptions: Partial<SimpleGitOptions> = {
        // Define Git options that will be used to configure the SimpleGit instance
    };

    private readonly _repository: SimpleGit; // The SimpleGit instance that provides methods for interacting with the Git repository
    constructor() {
        const sourceRepoPath = tl.getInput('sourceRepoPath', false) ?? '.';
        this.gitOptions = {
            baseDir: sourceRepoPath,
        };
        // Initialize the SimpleGit repository with the defined options
        this._repository = simpleGit(this.gitOptions);
        // Set the pager to 'cat' to simplify output during Git operations
        this._repository.addConfig('core.pager', 'cat');
        // Disable Git's path quoting for improved output
        this._repository.addConfig('core.quotepath', 'false');
        // Configure credential helper to use OAuth token for authentication
        this._repository.addConfig(
            'credential.helper',
            `!f() { echo username=oauth2; echo password=${tl.getVariable("System.AccessToken")}; }; f`
        );
    }

    /**
     * Retrieves the list of changed files between the target branch and the current branch,
     * filtering by specified file extensions and excluding certain files as required.
     *
     * @param fileExtensions - A comma-separated string of file extensions to include.
     * @param filesToExclude - A comma-separated string of filenames to exclude.
     * @param foldersToExclude - A comma-separated string of folder names to exclude.
     * @returns A promise that resolves to an array of file paths that have changed.
     */
    public async GetChangedFiles(fileExtensions: string | undefined, filesToExclude: string | undefined, foldersToExclude: string | undefined): Promise<string[]> {
        // Fetch the latest changes from the remote repository
        await this._repository.fetch();

        // Obtain the name of the target branch
        let targetBranch = this.GetTargetBranch();

        // Get the names of changed files between the current branch and the target branch
        let diffs = await this._repository.diff([targetBranch, '--name-only', '--diff-filter=AM']);
        let files = diffs.split('\n').filter((line: string) => line.trim().length > 0); // Split into lines and filter out empty entries
        // Filter out binary files by checking against the binaryExtensions list
        let filesToReview = files.filter((file: string) => !binaryExtensions.includes(file.slice((file.lastIndexOf(".") - 1 >>> 0) + 2)));

        if (fileExtensions) {
            console.log(`File extensions specified: ${fileExtensions}`);
            // Include only files that match specified extensions
            let fileExtensionsToInclude = fileExtensions.trim().split(',');
            filesToReview = filesToReview.filter((file: string) => fileExtensionsToInclude.includes(file.substring(file.lastIndexOf('.'))));
        } else {
            console.log('No file extensions specified. All files will be reviewed.');
        }

        if (filesToExclude) {
            // Exclude any files that match the specified filenames
            let fileNamesToExclude = filesToExclude.trim().split(',');
            filesToReview = filesToReview.filter((file: string) => !fileNamesToExclude.includes(file.split('/').pop()!.trim()));
        }
        if (foldersToExclude) {
            // Exclude any files that match the specified folders
            let foldersToExcludeArray = foldersToExclude.trim().split(',');
            filesToReview = filesToReview.filter((file: string) => {
                return !foldersToExcludeArray.some(folder => file.startsWith(folder.trim() + '/'));
            });
        }

        return filesToReview; // Return the filtered list of changed files
    }

    /**
     * Retrieves the diff of a specified file between the target branch and the current branch.
     * Returns a unified diff format that shows added, removed, and modified lines with context.
     *
     * @param fileName - The name of the file to retrieve the diff for.
     * @param contextLines - Number of context lines to include (default: 5)
     * @returns A promise that resolves to the diff output of the specified file in unified format.
     * @throws Error if the file doesn't exist or git operations fail.
     */
    public async GetDiff(fileName: string, contextLines: number = 5): Promise<string> {
        try {
            // Obtain the name of the target branch
            const targetBranch = this.GetTargetBranch();

            // Get the diff of the specified file with enhanced options for better AI analysis
            const diff = await this._repository.diff([
                targetBranch,
                `--unified=${contextLines}`, // Customizable context lines
                '--no-prefix',        // Remove a/ and b/ prefixes for cleaner output
                '--text',             // Treat all files as text (avoid binary detection issues)
                '--ignore-space-at-eol', // Ignore whitespace at end of lines
                '--',                 // Separator to avoid filename conflicts with git options
                fileName
            ]);

            // Validate that we got a meaningful diff
            if (!diff || diff.trim().length === 0) {
                console.warn(`No diff content found for file: ${fileName}`);
                return '';
            }

            return diff.trim(); // Return the computed diff output with cleaned whitespace
        } catch (error) {
            console.error(`Failed to get diff for file ${fileName}: ${error}`);
            throw new Error(`Unable to retrieve diff for ${fileName}: ${error}`);
        }
    }

    /**
     * Retrieves an enhanced diff with line numbers for better AI analysis and line-level commenting.
     * This version provides more context and structured information for AI processing.
     *
     * @param fileName - The name of the file to retrieve the diff for.
     * @param contextLines - Number of context lines to include (default: 5)
     * @returns A promise that resolves to an enhanced diff with line number information.
     */
    public async GetEnhancedDiff(fileName: string, contextLines: number = 5): Promise<{
        diff: string;
        numberedDiff: string[];
        addedLines: { lineNumber: number; content: string }[];
        removedLines: { lineNumber: number; content: string }[];
        modifiedLines: { oldLineNumber: number; newLineNumber: number; oldContent: string; newContent: string }[];
    }> {
        try {
            const targetBranch = this.GetTargetBranch();

            // Get detailed diff with line numbers
            const diff = await this._repository.diff([
                targetBranch,
                `--unified=${contextLines}`,
                '--no-prefix',
                '--text',
                '--',
                fileName
            ]);

            // Parse the diff to extract line-level information and generate numbered diff
            const parsedDiff = this.parseDiffForLineNumbers(diff);
            const numberedDiff = this.generateNumberedDiff(diff);

            return {
                diff: diff.trim(),
                numberedDiff,
                addedLines: parsedDiff.added,
                removedLines: parsedDiff.removed,
                modifiedLines: parsedDiff.modified
            };
        } catch (error) {
            console.error(`Failed to get enhanced diff for file ${fileName}: ${error}`);
            return {
                diff: '',
                numberedDiff: [],
                addedLines: [],
                removedLines: [],
                modifiedLines: []
            };
        }
    }

    /**
     * Parses a unified diff to extract line number information for added, removed, and modified lines.
     * This helps with precise line-level commenting in pull requests.
     *
     * @param diff - The unified diff string to parse.
     * @returns An object containing arrays of added, removed, and modified lines with their line numbers.
     */
    private parseDiffForLineNumbers(diff: string): {
        added: { lineNumber: number; content: string }[];
        removed: { lineNumber: number; content: string }[];
        modified: { oldLineNumber: number; newLineNumber: number; oldContent: string; newContent: string }[];
    } {
        const lines = diff.split('\n');
        const added: { lineNumber: number; content: string }[] = [];
        const removed: { lineNumber: number; content: string }[] = [];
        const modified: { oldLineNumber: number; newLineNumber: number; oldContent: string; newContent: string }[] = [];

        let currentOldLine = 0;
        let currentNewLine = 0;

        for (const line of lines) {
            // Parse hunk headers like @@ -1,7 +1,8 @@
            const hunkRegex = /^@@ -(\d+),?\d* \+(\d+),?\d* @@/;
            const hunkMatch = hunkRegex.exec(line);
            if (hunkMatch) {
                currentOldLine = parseInt(hunkMatch[1]);
                currentNewLine = parseInt(hunkMatch[2]);
                continue;
            }

            // Skip metadata lines
            if (line.startsWith('diff --git') || line.startsWith('index ') || 
                line.startsWith('+++') || line.startsWith('---')) {
                continue;
            }

            // Process line changes
            if (line.startsWith('+') && !line.startsWith('+++')) {
                // Added line
                added.push({
                    lineNumber: currentNewLine,
                    content: line.substring(1) // Remove the + prefix
                });
                currentNewLine++;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
                // Removed line
                removed.push({
                    lineNumber: currentOldLine,
                    content: line.substring(1) // Remove the - prefix
                });
                currentOldLine++;
            } else if (line.startsWith(' ')) {
                // Unchanged line (context)
                currentOldLine++;
                currentNewLine++;
            }
        }

        return { added, removed, modified };
    }

    /**
     * Generates a numbered diff with exact line numbers from the new version of the file.
     * This creates a clean, AI-reviewable diff block with accurate line numbering.
     *
     * @param diff - The unified diff string to parse.
     * @returns An array of strings with line numbers and content formatted for AI review.
     */
    private generateNumberedDiff(diff: string): string[] {
        const lines = diff.split('\n');
        const numberedDiff: string[] = [];
        
        let oldLine = 0;
        let newLine = 0;

        for (const line of lines) {
            // Parse hunk headers like @@ -a,b +c,d @@
            const hunkRegex = /^@@ -(\d+),?\d* \+(\d+),?\d* @@/;
            const hunkMatch = hunkRegex.exec(line);
            
            if (hunkMatch) {
                oldLine = parseInt(hunkMatch[1]);
                newLine = parseInt(hunkMatch[2]);
                // Add hunk header to output for context
                numberedDiff.push(line);
                continue;
            }

            // Skip metadata lines (diff --git, index, ---, +++)
            if (line.startsWith('diff --git') || line.startsWith('index ') || 
                line.startsWith('+++') || line.startsWith('---')) {
                continue;
            }

            // Process actual diff lines
            if (line.startsWith('+') && !line.startsWith('+++')) {
                // Addition: use new line number
                const content = line.substring(1); // Remove the + prefix
                numberedDiff.push(`${newLine} +${content}`);
                newLine++;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
                // Deletion: use old line number
                const content = line.substring(1); // Remove the - prefix
                numberedDiff.push(`${oldLine} -${content}`);
                oldLine++;
            } else if (line.startsWith(' ')) {
                // Context line: use new line number, increment both counters
                const content = line.substring(1); // Remove the space prefix
                numberedDiff.push(`${newLine}  ${content}`);
                oldLine++;
                newLine++;
            }
        }

        return numberedDiff;
    }

    /**
     * Retrieves the name of the target branch for pull requests, checking Azure DevOps variables
     * to ensure accurate identification of the target branch.
     *
     * @returns The name of the target branch.
     * @throws An error if the target branch cannot be determined.
     */
    private GetTargetBranch(): string {
        // Attempt to get the target branch name from the pull request Azure DevOps variables
        let targetBranchName = tl.getVariable('System.PullRequest.TargetBranchName');

        // Use nullish coalescing assignment for cleaner code
        targetBranchName ??= tl.getVariable('System.PullRequest.TargetBranch')?.replace('refs/heads/', '');

        if (!targetBranchName) {
            // Throw an error if no target branch could be found
            throw new Error(`Could not find target branch`);
        }

        return `origin/${targetBranchName}`; // Return the fully qualified target branch name
    }
}
