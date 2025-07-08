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
        console.log('Repository Source URI:', sourceUri);
        
        if (sourceUri) {
            // Extract the repository name from the _git/ part
            const repoNameMatch = sourceUri.match(/_git\/([^/?]+)/);
            if (repoNameMatch) {
                const repoName = repoNameMatch[1];
                console.log('Using repository name from source URI:', repoName);
                return repoName;
            }
        }
        
        // Fallback to Build.Repository.Name
        const fallback = tl.getVariable('Build.Repository.Name');
        console.log('Using fallback repository name:', fallback);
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

    public async AddComment(fileName: string, comment: string, lineNumber?: number): Promise<boolean> {
        try {
            console.log('========== Start AddComment ==========');
            console.log(`Input fileName: "${fileName}"`);
            console.log(`Input lineNumber: ${lineNumber}`);
            console.log(`Input comment length: ${comment.length} characters`);

        // Log source URI for debugging file path issues
        const sourceUri = tl.getVariable('System.PullRequest.SourceRepositoryUri');
        console.log('Source URI:', sourceUri);
        
        const now = new Date().toISOString();
        
        // Body of the request for adding a comment            // Get PR details to get the correct iteration context
            const prDetails = await this.getPullRequestDetails();
            if (!prDetails) {
                console.error('Failed to get PR details, cannot add comment');
                return false;
            }

            const currentIteration = prDetails.iteration?.id ?? 1;
            console.log(`Current PR iteration: ${currentIteration}`);

            let body: any = {
                id: -1,
                comments: [
                    {
                        content: comment,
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
                    changeTrackingId: 1, // Tracking ID for change
                    iterationContext: {
                        firstComparingIteration: 1, // Version information for the comparison
                        secondComparingIteration: 2 // Version information for the comparison
                    }
                }
        };

        // Only add threadContext if we have a specific file to comment on
        if (fileName.length > 0) {
            console.log('File name provided, adding threadContext');
            // Ensure file path starts with / like in the UI
            const normalizedFilePath = fileName.startsWith('/') ? fileName : `/${fileName}`;
            console.log(`Original filePath: "${fileName}"`);
            console.log(`Normalized filePath: "${normalizedFilePath}"`);
            
            const threadContext = {
                filePath: normalizedFilePath,
                ...(lineNumber !== undefined && {
                    rightFileStart: { line: lineNumber, offset: 1 },
                    rightFileEnd: { line: lineNumber, offset: 1 }
                })
            };
            body.threadContext = threadContext;
            
            // Debug logging for thread context
            console.log('Thread Context:', JSON.stringify(threadContext, null, 2));
        } else {
            console.log('No file name provided, creating general PR comment');
        }

        let endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads?api-version=${apiVersion}`;

        // Log endpoint and full request details
        console.log('========== Request Details ==========');
        console.log(`API Endpoint: ${endpoint}`);
        console.log('Request Headers:', {
            'Authorization': 'Bearer [token hidden]',
            'Content-Type': 'application/json; charset=utf-8'
        });
        console.log('Request Body:', JSON.stringify(body, null, 2));
        
        // Log variables used in endpoint construction
        console.log('========== Variables Used ==========');
        console.log(`Collection URI: ${this._collectionUri}`);
        console.log(`Team Project ID: ${this._teamProjectId}`);
        console.log(`Repository Name: ${this._repositoryName}`);
        console.log(`Pull Request ID: ${this._pullRequestId}`);
        console.log(`API Version: ${apiVersion}`);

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

        console.log('========== Response Details ==========');
        console.log(`Response Status: ${response.status} ${response.statusText}`);

        if (!response.ok) {
            const responseText = await response.text();
            console.error('Error Response Body:', responseText);
            try {
                // Try to parse error response as JSON for better formatting
                const errorJson = JSON.parse(responseText);
                console.error('Parsed Error Response:', JSON.stringify(errorJson, null, 2));
            } catch (e) {
                // If not JSON, leave as is
                console.error('Raw Error Response:', responseText);
            }
            
            if (response.status == 401) {
                tl.setResult(tl.TaskResult.Failed, "The Build Service must have 'Contribute to pull requests' access to the repository. See https://stackoverflow.com/a/57985733 for more information");
            }
            tl.warning(`${response.status} ${response.statusText}: ${responseText}`);
        } else {
            const responseJson = await response.json();
            console.log('Success Response:', JSON.stringify(responseJson, null, 2));
        }
        
        console.log('========== End AddComment ==========\n');

        return response.ok; // Return the success status
        } catch (error) {
            console.error('Error in AddComment:', error);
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

    // Method to delete all comments made by the Build Service in the pull request
    public async DeleteComments() {
        console.log('========== DeleteComments Start ==========');
        
        // Getting the name of the collection from the collection URI
        let collectionName = this._collectionUri.replace('https://', '').replace('http://', '').split('/')[1];
        let buildServiceName = `${tl.getVariable('System.TeamProject')} Build Service (${collectionName})`;
        console.log(`Looking for comments from: ${buildServiceName}`);

        // Retrieve all threads in the pull request
        console.log('Retrieving threads...');
        let threads = await this.GetThreads();
        console.log(`Found ${threads.length} threads to process`);

        // Iterate through each thread to retrieve and delete comments
        for (let thread of threads) {
            console.log(`Processing thread ID: ${thread?.id}`);
            let comments = await this.GetComments(thread);
            
            if (!comments?.value) {
                console.log('No comments found in thread');
                continue;
            }

            const matchingComments = comments.value.filter((comment: any) => 
                comment?.author?.displayName === buildServiceName
            );
            console.log(`Found ${matchingComments.length} comments to delete in thread`);

            // Delete matching comments
            for (let comment of matchingComments) {
                console.log(`Deleting comment ID: ${comment.id}`);
                await this.DeleteComment(thread, comment);
            }
        }
        
        console.log('========== DeleteComments End ==========');
    }

    // Method to retrieve all threads associated with the pull request
    public async GetThreads(): Promise<any[]> {
        // Constructing endpoint to get threads
        let threadsEndpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/threads?api-version=${apiVersion}`;

        console.log('========== GetThreads Details ==========');
        console.log(`API Endpoint: ${threadsEndpoint}`);
        console.log('Variables Used:');
        console.log(`Collection URI: ${this._collectionUri}`);
        console.log(`Team Project ID: ${this._teamProjectId}`);
        console.log(`Repository Name: ${this._repositoryName}`);
        console.log(`Pull Request ID: ${this._pullRequestId}`);

        // Sending request to retrieve threads
        let threadsResponse = await fetch(threadsEndpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent
        });

        console.log(`Response Status: ${threadsResponse.status} ${threadsResponse.statusText}`);

        // Handle response status
        if (!threadsResponse.ok) {
            const errorText = await threadsResponse.text();
            console.error('Error Response:', errorText);
            tl.warning(`Failed to retrieve threads from url ${threadsEndpoint} the response was ${threadsResponse.statusText}`);
            return []; // Return empty array on error
        }

        try {
            const threads = await threadsResponse.json();
            console.log(`Retrieved ${threads.value?.length ?? 0} threads`);
            
            if (!threads.value) {
                console.log('No threads found in response');
                return [];
            }

            const filteredThreads = threads.value.filter((thread: any) => thread.threadContext !== null);
            console.log(`Found ${filteredThreads.length} threads with context`);
            return filteredThreads;
        } catch (error) {
            console.error('Error parsing threads response:', error);
            return [];
        }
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