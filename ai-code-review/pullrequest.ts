import * as tl from "azure-pipelines-task-lib/task";
import { Agent } from "https";
import fetch from 'node-fetch';

const apiVersion = '5.0-preview.1';

export class PullRequest {
    private readonly _httpsAgent: Agent;

    private readonly _collectionUri: string;
    private readonly _teamProjectId: string;
    private readonly _repositoryName: string;
    private readonly _pullRequestId: string;
    private readonly _author: string;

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
        const fallback = tl.getVariable('Build.Repository.Name');
        const match = sourceUri?.match(/_git\/([^/]+)$/);
        return match?.[1] ?? fallback!;
    }

    // Method to add a comment to a pull request
    public async AddComment(fileName: string, comment: string, lineNumber?: number): Promise<boolean> {
        console.info(`Comment added to ${fileName}`); // Log the file name where the comment is added

        // Body of the request for adding a comment
        let body: any = {
            comments: [
                {
                    content: comment, // Content of the comment
                    commentType: 1 // Type of the comment (1 indicates a text comment, 2 indicates a suggestion)
                }
            ],
            status: 1, // Status of the thread (1 means active)
            pullRequestThreadContext: {
                changeTrackingId: 2, // Tracking ID for change (using 2 like in UI)
                iterationContext: {
                    firstComparingIteration: 1, // Version information for the comparison
                    secondComparingIteration: 1 // Using same iteration like in UI
                }
            }
        };

        // Only add threadContext if we have a specific file to comment on
        if (fileName.length > 0) {
            // Ensure file path starts with / like in the UI
            const normalizedFilePath = fileName.startsWith('/') ? fileName : `/${fileName}`;
            
            body.threadContext = {
                filePath: normalizedFilePath,
                ...(lineNumber !== undefined && {
                    rightFileStart: { line: lineNumber, offset: 1 },
                    rightFileEnd: { line: lineNumber, offset: 1 }
                })
            };
            // Debug logging to see what's being sent
            console.debug(`Adding comment to file '${normalizedFilePath}' at line ${lineNumber ?? 'N/A'}`);
        } else {
            console.debug(`Adding general PR comment (no specific file)`);
        }

        let endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads?api-version=${apiVersion}`;

        // Enhanced debug logging
        console.debug(`API Endpoint: ${endpoint}`);
        console.debug(`Request body:`, JSON.stringify(body, null, 2));

        // Sending POST request to add the comment
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`, // Auth headers
                'Content-Type': 'application/json; charset=utf-8' // Match UI content type
            },
            body: JSON.stringify(body), // Stringify the body
            agent: this._httpsAgent // Use the HTTPS agent
        });

        // Enhanced response logging
        console.debug(`Response status: ${response.status} ${response.statusText}`);
        
        if (!response.ok) {
            const responseText = await response.text();
            console.error(`Response body: ${responseText}`);
            
            if (response.status == 401) {
                // If unauthorized, set the task result as failed, with instructions
                tl.setResult(tl.TaskResult.Failed, "The Build Service must have 'Contribute to pull requests' access to the repository. See https://stackoverflow.com/a/57985733 for more information");
            }
            tl.warning(`${response.status} ${response.statusText}: ${responseText}`); // Log a warning for other response errors            
        } else {
            const responseData = await response.json();
            console.debug(`Success response:`, JSON.stringify(responseData, null, 2));
        }

        return response.ok; // Return the success status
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

    // Method to delete all comments made by the Build Service in the pull request
    public async DeleteComments() {
        // Getting the name of the collection from the collection URI
        let collectionName = this._collectionUri.replace('https://', '').replace('http://', '').split('/')[1];
        let buildServiceName = `${tl.getVariable('System.TeamProject')} Build Service (${collectionName})`; // Construct build service name

        // Retrieve all threads in the pull request
        let threads = await this.GetThreads();

        // Iterate through each thread to retrieve and delete comments
        for (let thread of threads as any[]) {
            let comments = await this.GetComments(thread);

            // Filter comments to find those authored by the Build Service and delete them
            for (let comment of comments.value.filter((comment: any) => comment.author.displayName === buildServiceName) as any[]) {
                await this.DeleteComment(thread, comment);
            }
        }
    }

    // Method to retrieve all threads associated with the pull request
    public async GetThreads(): Promise<never[]> {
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
        }

        let threads = await threadsResponse.json(); // Parse the response as JSON
        return threads.value.filter((thread: any) => thread.threadContext !== null); // Return threads that have a context
    }

    // Method to get comments from a specific thread
    public async GetComments(thread: any): Promise<any> {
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
        }

        return await commentsResponse.json(); // Return comments as JSON
    }
}