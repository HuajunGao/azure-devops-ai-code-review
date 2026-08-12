import * as tl from "azure-pipelines-task-lib/task";
import { Agent } from "https";
import fetch from 'node-fetch';
import { createHash } from 'crypto';
import { getBuildServiceName, ADO_API_VERSION } from './utils/devops';

const apiVersion = ADO_API_VERSION;
type CommentKind = 'summary' | 'line' | 'followup-reply' | 'followup-new';

interface CommentMetadataOptions {
    model?: string;
    extensionVersion?: string;
    kind?: CommentKind;
    threadId?: number;
}

interface ParsedCommentMetadata {
    bot?: string;
    version?: string;
    file?: string | null;
    range?: number[];
    commentId?: string;
    iterationId?: number;
    model?: string | null;
    kind?: CommentKind;
    threadId?: number;
}

export class PullRequest {
    private readonly _httpsAgent: Agent;

    private readonly _collectionUri: string;
    private readonly _teamProjectId: string;
    private readonly _repositoryName: string;
    private readonly _pullRequestId: string;
    private readonly _author: string;
    private _cachedIterations: any = null;
    private _cachedThreads: any[] | null = null;
    private _threadCommentsCache = new Map<number, any>();
    private _metadataCommentIndex: Map<string, { threadId: number; commentId: number }> | null = null;
    private static readonly METADATA_TRAILER_REGEX = /\n?<!-- ai-review:\{[\s\S]*\} -->\s*$/;
    private static readonly METADATA_INLINE_REGEX = /<!-- ai-review:(\{[\s\S]*?\}) -->/;

    constructor() {
        this._httpsAgent = new Agent({ rejectUnauthorized: false });

        this._collectionUri = tl.getVariable('System.TeamFoundationCollectionUri')!;
        this._teamProjectId = tl.getVariable('System.TeamProjectId')!;
        this._pullRequestId = tl.getVariable('System.PullRequest.PullRequestId')!;
        this._repositoryName = this.resolveRepositoryName();
        this._author = 'Scalene AI Code Reviewer';
    }

    private resolveRepositoryName(): string {
        const sourceUri = tl.getVariable('System.PullRequest.SourceRepositoryUri');

        if (sourceUri) {
            // Extract the repository name from the _git/ part
            const repoNameMatch = sourceUri.match(/_git\/([^/?]+)/);
            if (repoNameMatch) {
                const repoName = repoNameMatch[1];
                return repoName;
            }
        }

        // Fallback to Build.Repository.Name
        const fallback = tl.getVariable('Build.Repository.Name');
        return fallback!;
    }

    // Method to add a comment to a pull request
    private async getPullRequestDetails(): Promise<any> {
        const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}?api-version=${apiVersion}`;
        const response = await fetch(endpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent
        });

        if (!response.ok) {
            console.error(`Failed to get PR details: ${response.status} ${response.statusText}`);
            return null;
        }

        return await response.json();
    }

    /**
     * The PR's own title/description as written by the author — used to ground a
     * generated summary in the author's stated intent rather than the diff alone.
     */
    public async GetPullRequestInfo(): Promise<{ title: string; description: string } | null> {
        const details = await this.getPullRequestDetails();
        if (!details) {
            return null;
        }

        return {
            title: typeof details.title === 'string' ? details.title : '',
            description: typeof details.description === 'string' ? details.description : ''
        };
    }

    public async getIterations(): Promise<any> {
        if (this._cachedIterations) {
            return this._cachedIterations;
        }

        const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/iterations?api-version=${apiVersion}&includeCommits=true`;

        const response = await fetch(endpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent
        });

        if (!response.ok) {
            console.error(`Failed to get PR iterations: ${response.status} ${response.statusText}`);
            return null;
        }
        const iterations = await response.json();

        // Cache the iterations data
        this._cachedIterations = iterations;

        // Always fetch changes separately since iterations response doesn't include them
        if (iterations.value && iterations.value.length > 0) {
            await this.fetchIterationChanges(iterations);
        }

        return iterations;
    }

    // Get the changes between two iterations (base vs target)

    public async getIterationChanges(baseIterationId: number, targetIterationId: number): Promise<any> {
        const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/iterations/${baseIterationId}/changes?$compareTo=${targetIterationId}&api-version=${apiVersion}`;

        const response = await fetch(endpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent
        });

        if (!response.ok) {
            console.error(`Failed to get iteration changes: ${response.status} ${response.statusText}`);
            return null;
        }

        return await response.json();
    }

    // Method to fetch changes for each iteration separately
    private async fetchIterationChanges(iterations: any): Promise<void> {
        if (!iterations.value) return;

        for (const iteration of iterations.value) {
            try {
                // Use the correct endpoint format for iteration changes
                const changesEndpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/iterations/${iteration.id}/changes?api-version=${apiVersion}`;

                const response = await fetch(changesEndpoint, {
                    headers: {
                        'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                        'Content-Type': 'application/json'
                    },
                    agent: this._httpsAgent
                });

                if (response.ok) {
                    const changesData = await response.json();

                    // The response structure might be different - let's check for various possible structures
                    if (changesData.changeEntries) {
                        iteration.changes = changesData.changeEntries;
                    } else if (changesData.value) {
                        iteration.changes = changesData.value;
                    } else if (Array.isArray(changesData)) {
                        iteration.changes = changesData;
                    }
                } else {
                    console.error(`Failed to fetch changes for iteration ${iteration.id}: ${response.status} ${response.statusText}`);
                }
            } catch (error) {
                console.error(`Error fetching changes for iteration ${iteration.id}:`, error);
            }
        }
    }

    // Method to get changeTrackingId for a specific file
    private getFileChangeTrackingId(iterations: any, filePath: string): number {
        if (!iterations?.value || iterations.value.length === 0) {
            return 1;
        }

        // Get the latest iteration (highest id)
        const latestIteration = iterations.value.reduce((latest: any, current: any) =>
            current.id > latest.id ? current : latest
        );

        // Look for the file in the iteration changes
        if (latestIteration.changes) {
            for (const change of latestIteration.changes) {
                const changePath = change.item?.path;

                if (changePath === filePath) {
                    return change.changeTrackingId;
                }
            }
        }

        // If file not found in changes, try to find it in any iteration
        for (const iteration of iterations.value) {
            if (iteration.changes) {
                for (const change of iteration.changes) {
                    if (change.item?.path === filePath) {
                        return change.changeTrackingId;
                    }
                }
            }
        }

        // Fallback: use the latest iteration ID
        return latestIteration.id;
    }

    private normalizeFilePath(filePath: string): string {
        if (!filePath) {
            return '';
        }
        return filePath.startsWith('/') ? filePath.substring(1) : filePath;
    }

    private normalizeCommentBody(content: string): string {
        return content
            .replace(PullRequest.METADATA_TRAILER_REGEX, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    private buildCommentMetadataTag(
        comment: string,
        fileName: string,
        startLine: number,
        endLine: number,
        iterationId: number,
        options?: CommentMetadataOptions
    ): string {
        const normalizedFile = this.normalizeFilePath(fileName);
        const normalizedComment = this.normalizeCommentBody(comment);
        const hashSeed = `${normalizedFile}:${startLine}:${endLine}:${normalizedComment}`;
        const commentId = createHash('sha1').update(hashSeed).digest('hex').substring(0, 12);

        const payload: any = {
            bot: 'ai-review-bot',
            version: options?.extensionVersion || 'unknown',
            file: normalizedFile || null,
            range: [startLine, endLine],
            commentId,
            iterationId,
            model: options?.model || null,
            kind: options?.kind || (normalizedFile ? 'line' : 'summary')
        };

        if (typeof options?.threadId === 'number') {
            payload.threadId = options.threadId;
        }

        return `<!-- ai-review:${JSON.stringify(payload)} -->`;
    }

    private appendCommentMetadata(
        comment: string,
        fileName: string,
        startLine: number,
        endLine: number,
        iterationId: number,
        options?: CommentMetadataOptions
    ): string {
        const baseContent = comment.replace(PullRequest.METADATA_TRAILER_REGEX, '').trimEnd();
        const metadataTag = this.buildCommentMetadataTag(comment, fileName, startLine, endLine, iterationId, options);
        return `${baseContent}\n\n${metadataTag}`;
    }

    private extractCommentMetadata(content: string): ParsedCommentMetadata | null {
        const match = PullRequest.METADATA_INLINE_REGEX.exec(content);
        if (!match?.[1]) {
            return null;
        }

        try {
            const parsed = JSON.parse(match[1]) as ParsedCommentMetadata;
            return parsed;
        } catch (error) {
            console.warn(`Failed to parse ai-review metadata from comment: ${error}`);
            return null;
        }
    }

    private clearThreadCaches(): void {
        this._cachedThreads = null;
        this._threadCommentsCache.clear();
        this._metadataCommentIndex = null;
    }

    private async buildMetadataCommentIndex(): Promise<Map<string, { threadId: number; commentId: number }>> {
        if (this._metadataCommentIndex) {
            return this._metadataCommentIndex;
        }

        const index = new Map<string, { threadId: number; commentId: number }>();
        const threads = await this.GetThreads();
        for (const thread of threads) {
            const threadIdValue = thread?.id;
            if (typeof threadIdValue !== 'number') {
                continue;
            }

            let comments = thread?.comments;
            if (!Array.isArray(comments?.value)) {
                comments = await this.GetComments(thread);
            }

            if (!Array.isArray(comments?.value)) {
                continue;
            }

            for (const c of comments.value) {
                const content = typeof c?.content === 'string' ? c.content : '';
                const metadata = this.extractCommentMetadata(content);
                if (metadata?.commentId && typeof c?.id === 'number' && !index.has(metadata.commentId)) {
                    index.set(metadata.commentId, { threadId: threadIdValue, commentId: c.id });
                }
            }
        }

        this._metadataCommentIndex = index;
        return index;
    }

    private rememberMetadataComment(commentId: string | undefined, threadId: number | undefined, commentIdValue: number | undefined): void {
        if (!commentId || typeof threadId !== 'number' || typeof commentIdValue !== 'number') {
            return;
        }

        if (!this._metadataCommentIndex) {
            this._metadataCommentIndex = new Map<string, { threadId: number; commentId: number }>();
        }
        this._metadataCommentIndex.set(commentId, { threadId, commentId: commentIdValue });
    }

    private async findExistingCommentByMetadataId(commentId: string, threadId?: number): Promise<{ threadId: number; commentId: number } | null> {
        if (!commentId) {
            return null;
        }

        const index = await this.buildMetadataCommentIndex();
        const existing = index.get(commentId) || null;
        if (!existing) {
            return null;
        }

        if (typeof threadId === 'number' && existing.threadId !== threadId) {
            return null;
        }

        return existing;
    }

    public async AddComment(fileName: string, comment: string, startLine: number, endLine: number, metadataOptions?: CommentMetadataOptions): Promise<{ ok: boolean; threadId?: number; commentId?: number; }> {
        try {
            const now = new Date().toISOString();

            // Get PR details to get the correct iteration context
            const prDetails = await this.getPullRequestDetails();
            if (!prDetails) {
                console.error('Failed to get PR details, cannot add comment');
                return { ok: false };
            }

            const currentIteration = prDetails.iteration?.id ?? 1;
            const commentWithMetadata = this.appendCommentMetadata(
                comment,
                fileName,
                startLine,
                endLine,
                currentIteration,
                metadataOptions
            );
            const metadata = this.extractCommentMetadata(commentWithMetadata);
            const metadataCommentId = metadata?.commentId;
            if (metadataCommentId) {
                const existing = await this.findExistingCommentByMetadataId(metadataCommentId);
                if (existing) {
                    console.info(`Skipping duplicate AddComment for metadata commentId ${metadataCommentId} (thread ${existing.threadId}, comment ${existing.commentId})`);
                    return { ok: true, threadId: existing.threadId, commentId: existing.commentId };
                }
            }

            // Get iterations to find the correct changeTrackingId for the file
            let fileChangeTrackingId = 1; // Default fallback
            if (fileName.length > 0) {
                const normalizedFilePath = fileName.startsWith('/') ? fileName : `/${fileName}`;
                const iterations = await this.getIterations();
                if (iterations) {
                    fileChangeTrackingId = this.getFileChangeTrackingId(iterations, normalizedFilePath);
                }
            }

            let body: any = {
                id: -1,
                comments: [
                    {
                        content: commentWithMetadata,
                        commentType: 1
                    }
                ],
                status: 1,
                lastUpdatedDate: now,
                publishedDate: now,
                properties: {
                    "Microsoft.TeamFoundation.Discussion.SupportsMarkdown": {
                        "type": "System.Int32",
                        "value": 1
                    },
                    "Microsoft.TeamFoundation.Discussion.UniqueID": {
                        "type": "System.String",
                        "value": `${Date.now()}-${Math.random().toString(36).substring(7)}`
                    }
                },
                pullRequestThreadContext: {
                    changeTrackingId: fileChangeTrackingId,
                    iterationContext: {
                        firstComparingIteration: currentIteration,
                        secondComparingIteration: currentIteration
                    }
                }
            };

            // Only add threadContext if we have a specific file to comment on
            if (fileName.length > 0) {
                // Ensure file path starts with / like in the UI
                const normalizedFilePath = fileName.startsWith('/') ? fileName : `/${fileName}`;

                const threadContext: any = {
                    filePath: normalizedFilePath,
                    rightFileStart: { line: startLine, offset: 1 },
                    rightFileEnd: { line: endLine + 1, offset: 1 }
                };

                body.threadContext = threadContext;
            }

            const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads?api-version=${apiVersion}`;

            // Sending POST request to add the comment
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                    'Content-Type': 'application/json; charset=utf-8'
                },
                body: JSON.stringify(body),
                agent: this._httpsAgent
            });

            if (!response.ok) {
                const responseText = await response.text();

                if (response.status == 401) {
                    tl.setResult(tl.TaskResult.Failed, "The Build Service must have 'Contribute to pull requests' access to the repository. See https://stackoverflow.com/a/57985733 for more information");
                }
                tl.warning(`${response.status} ${response.statusText}: ${responseText}`);
                return { ok: false };
            }

            // Try to fetch created thread and comment ids
            try {
                const createdThread = await response.json();
                const threadId: number | undefined = createdThread?.id;
                const firstComment = Array.isArray(createdThread?.comments) && createdThread.comments.length > 0
                    ? createdThread.comments[0]
                    : undefined;
                const commentId: number | undefined = firstComment?.id;
                this.clearThreadCaches();
                this.rememberMetadataComment(metadataCommentId, threadId, commentId);
                return { ok: true, threadId, commentId };
            } catch (e) {
                console.warn('Could not parse created thread response for IDs:', e);
                this.clearThreadCaches();
                return { ok: true };
            }
        } catch (error) {
            console.error('Error in AddComment:', error);
            return { ok: false };
        }
    }

    /**
     * Reply to an existing PR thread with a new comment.
     */
    public async ReplyToThread(threadId: number, content: string, parentCommentId?: number, metadataOptions?: CommentMetadataOptions): Promise<boolean> {
        try {
            const prDetails = await this.getPullRequestDetails();
            const currentIteration = prDetails?.iteration?.id ?? 1;
            const contentWithMetadata = this.appendCommentMetadata(
                content,
                '',
                1,
                1,
                currentIteration,
                {
                    ...metadataOptions,
                    kind: metadataOptions?.kind || 'followup-reply',
                    threadId
                }
            );
            const metadata = this.extractCommentMetadata(contentWithMetadata);
            const metadataCommentId = metadata?.commentId;
            if (metadataCommentId) {
                const existing = await this.findExistingCommentByMetadataId(metadataCommentId, threadId);
                if (existing) {
                    console.info(`Skipping duplicate ReplyToThread for metadata commentId ${metadataCommentId} (thread ${threadId}, comment ${existing.commentId})`);
                    return true;
                }
            }
            const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads/${threadId}/comments?api-version=${apiVersion}`;
            const body: any = {
                commentType: 1,
                content: contentWithMetadata
            };
            if (parentCommentId) {
                body.parentCommentId = parentCommentId;
            }

            const response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                    'Content-Type': 'application/json; charset=utf-8'
                },
                body: JSON.stringify(body),
                agent: this._httpsAgent
            });

            if (!response.ok) {
                const responseText = await response.text();
                tl.warning(`Failed to reply to thread ${threadId}: ${response.status} ${response.statusText}: ${responseText}`);
            }
            if (response.ok) {
                try {
                    const createdComment = await response.json();
                    this.clearThreadCaches();
                    this.rememberMetadataComment(metadataCommentId, threadId, createdComment?.id);
                } catch {
                    this.clearThreadCaches();
                }
            }
            return response.ok;
        } catch (error) {
            console.error('Error in ReplyToThread:', error);
            return false;
        }
    }

    /**
     * Overwrite an existing comment's content in place (used for a "sticky" summary
     * comment that gets updated across iterations instead of accumulating new ones).
     */
    public async UpdateComment(threadId: number, commentId: number, content: string, metadataOptions?: CommentMetadataOptions): Promise<boolean> {
        try {
            const prDetails = await this.getPullRequestDetails();
            const currentIteration = prDetails?.iteration?.id ?? 1;
            const contentWithMetadata = this.appendCommentMetadata(
                content,
                '',
                1,
                1,
                currentIteration,
                {
                    ...metadataOptions,
                    kind: metadataOptions?.kind || 'summary',
                    threadId
                }
            );

            const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads/${threadId}/comments/${commentId}?api-version=${apiVersion}`;
            const response = await fetch(endpoint, {
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                    'Content-Type': 'application/json; charset=utf-8'
                },
                body: JSON.stringify({ content: contentWithMetadata }),
                agent: this._httpsAgent
            });

            if (!response.ok) {
                const responseText = await response.text();
                tl.warning(`Failed to update comment ${commentId} in thread ${threadId}: ${response.status} ${response.statusText}: ${responseText}`);
            } else {
                this.clearThreadCaches();
            }
            return response.ok;
        } catch (error) {
            console.error('Error in UpdateComment:', error);
            return false;
        }
    }

    /**
     * Resolve/close a thread by setting its status (2 = fixed/closed).
     */
    public async ResolveThread(threadId: number, status: number = 2): Promise<boolean> {
        try {
            const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads/${threadId}?api-version=${apiVersion}`;
            const body: any = { status };
            const response = await fetch(endpoint, {
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                    'Content-Type': 'application/json; charset=utf-8'
                },
                body: JSON.stringify(body),
                agent: this._httpsAgent
            });

            if (!response.ok) {
                const responseText = await response.text();
                tl.warning(`Failed to resolve thread ${threadId}: ${response.status} ${response.statusText}: ${responseText}`);
            } else {
                // The cached thread list still shows the pre-resolve status; clear it so a
                // subsequent GetThreads() call (e.g. OCR's active-thread dedup) reflects reality.
                this.clearThreadCaches();
            }
            return response.ok;
        } catch (error) {
            console.error('Error in ResolveThread:', error);
            return false;
        }
    }

    // Method to delete a specific comment in a thread
    public async DeleteComment(thread: any, comment: any): Promise<boolean> {
        // Constructing the URL for deleting the comment
        let removeCommentUrl = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads/${thread.id}/comments/${comment.id}?api-version=${apiVersion}`;

        // Sending DELETE request to remove the comment
        let response = await fetch(removeCommentUrl, {
            method: 'DELETE',
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`, // Auth headers
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent // Use the HTTPS agent
        });

        // Handle response status
        if (!response.ok) {
            tl.warning(`Failed to delete comment from url ${removeCommentUrl} the response was ${response.statusText}`); // Log warning if deletion fails
        }

        return response.ok; // Return the success status
    }

    // Helper method to check if a thread has replies from other users
    private hasOtherUserReplies(comments: any[], buildServiceName: string): boolean {
        const otherUserComments = comments.filter((comment: any) => comment.author.displayName !== buildServiceName);
        return otherUserComments.length > 0;
    }

    // Helper method to process comments in a thread
    private async processThreadComments(thread: any, comments: any, buildServiceName: string): Promise<number> {
        let deletedCount = 0;

        console.info(`Thread ${thread.id}: Found ${comments.value.length} comments, threadContext: ${thread.threadContext ? 'present (line comment)' : 'null (summary comment)'}`);

        // Filter comments to find those authored by the Build Service
        const buildServiceComments = comments.value.filter((comment: any) => comment.author.displayName === buildServiceName);

        // Check if there are any non-Build Service comments (replies from other users)
        const hasOtherReplies = this.hasOtherUserReplies(comments.value, buildServiceName);
        const otherUserComments = comments.value.filter((comment: any) => comment.author.displayName !== buildServiceName);

        if (buildServiceComments.length > 0) {
            if (hasOtherReplies) {
                console.info(`Thread ${thread.id}: Found ${buildServiceComments.length} Build Service comments but skipping deletion due to ${otherUserComments.length} replies from other users`);
                const otherAuthors = otherUserComments.map((c: any) => c.author.displayName).join(', ');
                console.info(`Thread ${thread.id}: Other reply authors: [${otherAuthors}]`);
            } else {
                console.info(`Thread ${thread.id}: Found ${buildServiceComments.length} Build Service comments to delete (no other replies)`);

                for (let comment of buildServiceComments) {
                    const deleted = await this.DeleteComment(thread, comment);
                    if (deleted) {
                        deletedCount++;
                        console.info(`Successfully deleted comment ${comment.id} in thread ${thread.id}`);
                    }
                }
            }
        } else {
            // Log the authors we found for debugging
            const authors = comments.value.map((c: any) => c.author.displayName).join(', ');
            console.info(`Thread ${thread.id}: No Build Service comments found. Authors found: [${authors}]`);
        }

        return deletedCount;
    }

    // Method to delete all comments made by the Build Service in the pull request
    public async DeleteComments() {
        const buildServiceName = getBuildServiceName();
        this.clearThreadCaches();

        console.info(`Looking for comments by: "${buildServiceName}"`);

        // Retrieve all threads in the pull request
        let threads = await this.GetThreads();
        console.info(`Found ${threads.length} threads to check`);

        let totalCommentsDeleted = 0;

        // Iterate through each thread to retrieve and delete comments
        for (let thread of threads) {
            let comments = await this.GetComments(thread);

            if (!comments?.value) {
                continue;
            }

            const deletedInThread = await this.processThreadComments(thread, comments, buildServiceName);
            totalCommentsDeleted += deletedInThread;
        }

        console.info(`Total comments deleted: ${totalCommentsDeleted}`);

        // The thread list fetched above still reflects pre-deletion comments in memory;
        // clear it so a subsequent GetThreads() call reflects the server's current state.
        this.clearThreadCaches();
    }

    // Method to retrieve all threads associated with the pull request
    public async GetThreads(): Promise<any[]> {
        if (this._cachedThreads) {
            return this._cachedThreads;
        }

        // Constructing endpoint to get threads
        let threadsEndpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads?api-version=${apiVersion}`;

        // Sending request to retrieve threads
        let threadsResponse = await fetch(threadsEndpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`, // Auth headers
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent // Use the HTTPS agent
        });

        // Handle response status
        if (!threadsResponse.ok) {
            tl.warning(`Failed to retrieve threads from url ${threadsEndpoint} the response was ${threadsResponse.statusText}`); // Log warning for retrieval failure
            return []; // Return empty array on error
        }

        try {
            let threads = await threadsResponse.json(); // Parse the response as JSON

            if (!threads.value) {
                return [];
            }

            // Return all threads - both line-by-line comments (with threadContext) and summary comments (without threadContext)
            // This allows deletion of both types of comments
            console.info(`Retrieved ${threads.value.length} total threads (including both line comments and summary comments)`);
            this._cachedThreads = threads.value;
            return threads.value;
        } catch (error) {
            console.error('Error parsing threads response:', error);
            return [];
        }
    }

    // Method to get comments from a specific thread
    public async GetComments(thread: any): Promise<any> {
        const threadId = thread?.id;
        if (typeof threadId === 'number' && this._threadCommentsCache.has(threadId)) {
            return this._threadCommentsCache.get(threadId);
        }

        // Constructing endpoint to get comments for a thread
        let commentsEndpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads/${thread.id}/comments?api-version=${apiVersion}`;

        // Sending request to retrieve comments
        let commentsResponse = await fetch(commentsEndpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`, // Auth headers
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent // Use the HTTPS agent
        });

        // Handle response status
        if (!commentsResponse.ok) {
            tl.warning(`Failed to retrieve comments from url ${commentsEndpoint} the response was ${commentsResponse.statusText}`); // Log warning if retrieval fails
            return { value: [] };
        }

        try {
            const comments = await commentsResponse.json();
            if (typeof threadId === 'number') {
                this._threadCommentsCache.set(threadId, comments);
            }
            return comments;
        } catch (error) {
            tl.warning(`Failed to parse comments response from url ${commentsEndpoint}: ${error}`);
            return { value: [] };
        }
    }

}
