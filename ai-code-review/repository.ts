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
     * @returns A promise that resolves to an array of file paths that have changed.
     */
    public async GetChangedFiles(fileExtensions: string | undefined, filesToExclude: string | undefined): Promise<string[]> {
        // Fetch the latest changes from the remote repository
        await this._repository.fetch();

        // Obtain the name of the target branch
        let targetBranch = this.GetTargetBranch();

        // Get the names of changed files between the current branch and the target branch
        let diffs = await this._repository.diff([targetBranch, '--name-only', '--diff-filter=AM']);
        let files = diffs.split('\n').filter(line => line.trim().length > 0); // Split into lines and filter out empty entries
        // Filter out binary files by checking against the binaryExtensions list
        let filesToReview = files.filter(file => !binaryExtensions.includes(file.slice((file.lastIndexOf(".") - 1 >>> 0) + 2)));

        if (fileExtensions) {
            console.log(`File extensions specified: ${fileExtensions}`);
            // Include only files that match specified extensions
            let fileExtensionsToInclude = fileExtensions.trim().split(',');
            filesToReview = filesToReview.filter(file => fileExtensionsToInclude.includes(file.substring(file.lastIndexOf('.'))));
        } else {
            console.log('No file extensions specified. All files will be reviewed.');
        }

        if (filesToExclude) {
            // Exclude any files that match the specified filenames
            let fileNamesToExclude = filesToExclude.trim().split(',');
            filesToReview = filesToReview.filter(file => !fileNamesToExclude.includes(file.split('/').pop()!.trim()));
        }

        return filesToReview; // Return the filtered list of changed files
    }

    /**
     * Retrieves the diff of a specified file between the target branch and the current branch.
     *
     * @param fileName - The name of the file to retrieve the diff for.
     * @returns A promise that resolves to the diff output of the specified file.
     */
    public async GetDiff(fileName: string): Promise<string> {
        // Obtain the name of the target branch
        let targetBranch = this.GetTargetBranch();

        // Get the diff of the specified file
        let diff = await this._repository.diff([targetBranch, '--', fileName]);

        return diff; // Return the computed diff output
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

        if (!targetBranchName) {
            // If not available, try to get it from the ref format
            targetBranchName = tl.getVariable('System.PullRequest.TargetBranch')?.replace('refs/heads/', '');
        }

        if (!targetBranchName) {
            // Throw an error if no target branch could be found
            throw new Error(`Could not find target branch`);
        }

        return `origin/${targetBranchName}`; // Return the fully qualified target branch name
    }
}
