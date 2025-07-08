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
    private _cachedIterations: any = null;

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

    // Method to get pull request iterations
    private async getPullRequestIterations(): Promise<any> {
        if (this._cachedIterations) {
            console.log('Using cached iterations data');
            return this._cachedIterations;
        }

        const endpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/iterations?api-version=${apiVersion}&includeCommits=true`;
        
        console.log('========== Getting PR Iterations ==========');
        console.log(`Iterations API Endpoint: ${endpoint}`);
        
        const response = await fetch(endpoint, {
            headers: {
                'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                'Content-Type': 'application/json'
            },
            agent: this._httpsAgent
        });

        if (!response.ok) {
            console.error(`Failed to get PR iterations: ${response.status} ${response.statusText}`);
            const errorText = await response.text();
            console.error('Iterations API Error Response:', errorText);
            return null;
        }

        const iterations = await response.json();
        console.log('========== Raw Iterations Response ==========');
        console.log('Full Response:', JSON.stringify(iterations, null, 2));
        
        if (iterations.value && iterations.value.length > 0) {
            console.log(`Found ${iterations.value.length} iterations`);
            iterations.value.forEach((iteration: any, index: number) => {
                console.log(`Iteration ${index + 1}:`, {
                    id: iteration.id,
                    hasChanges: !!iteration.changes,
                    changesCount: iteration.changes?.length || 0,
                    description: iteration.description || 'No description'
                });
                
                if (iteration.changes && iteration.changes.length > 0) {
                    console.log(`  Changes in iteration ${iteration.id}:`);
                    iteration.changes.forEach((change: any, changeIndex: number) => {
                        console.log(`    Change ${changeIndex + 1}:`, {
                            changeTrackingId: change.changeTrackingId,
                            path: change.item?.path,
                            changeType: change.changeType
                        });
                    });
                } else {
                    console.log(`  No changes found in iteration ${iteration.id}`);
                }
            });
        } else {
            console.log('No iterations found in response');
        }
        
        // Cache the iterations data
        this._cachedIterations = iterations;
        
        // Always fetch changes separately since iterations response doesn't include them
        if (iterations.value && iterations.value.length > 0) {
            console.log('Fetching changes for all iterations since they are not included in iterations response...');
            await this.fetchIterationChanges(iterations);
        }
        
        return iterations;
    }

    // Method to fetch changes for each iteration separately
    private async fetchIterationChanges(iterations: any): Promise<void> {
        if (!iterations.value) return;

        for (const iteration of iterations.value) {
            try {
                // Use the correct endpoint format for iteration changes
                const changesEndpoint = `${this._collectionUri}${this._teamProjectId}/_apis/git/repositories/${this._repositoryName}/pullRequests/${this._pullRequestId}/iterations/${iteration.id}/changes?api-version=6.0`;
                console.log(`Fetching changes for iteration ${iteration.id}: ${changesEndpoint}`);
                
                const response = await fetch(changesEndpoint, {
                    headers: {
                        'Authorization': `Bearer ${tl.getVariable('System.AccessToken')}`,
                        'Content-Type': 'application/json'
                    },
                    agent: this._httpsAgent
                });

                if (response.ok) {
                    const changesData = await response.json();
                    console.log(`========== Changes Response for Iteration ${iteration.id} ==========`);
                    console.log('Full Changes Response:', JSON.stringify(changesData, null, 2));
                    
                    // The response structure might be different - let's check for various possible structures
                    if (changesData.changeEntries) {
                        iteration.changes = changesData.changeEntries;
                        console.log(`Added ${changesData.changeEntries.length} changes from changeEntries to iteration ${iteration.id}`);
                    } else if (changesData.value) {
                        iteration.changes = changesData.value;
                        console.log(`Added ${changesData.value.length} changes from value to iteration ${iteration.id}`);
                    } else if (Array.isArray(changesData)) {
                        iteration.changes = changesData;
                        console.log(`Added ${changesData.length} changes from array to iteration ${iteration.id}`);
                    } else {
                        console.log(`Unknown changes response structure for iteration ${iteration.id}`);
                    }
                } else {
                    const errorText = await response.text();
                    console.error(`Failed to fetch changes for iteration ${iteration.id}: ${response.status} ${response.statusText}`);
                    console.error(`Error response:`, errorText);
                }
            } catch (error) {
                console.error(`Error fetching changes for iteration ${iteration.id}:`, error);
            }
        }
    }

    // Method to get changeTrackingId for a specific file
    private getFileChangeTrackingId(iterations: any, filePath: string): number {
        console.log('========== Getting File ChangeTrackingId ==========');
        console.log(`Looking for file: "${filePath}"`);
        
        if (!iterations?.value || iterations.value.length === 0) {
            console.log('No iterations found, defaulting to changeTrackingId: 1');
            return 1;
        }

        // Get the latest iteration (highest id)
        const latestIteration = iterations.value.reduce((latest: any, current: any) => 
            current.id > latest.id ? current : latest
        );
        
        console.log(`Latest iteration ID: ${latestIteration.id}`);
        
        // Look for the file in the iteration changes
        if (latestIteration.changes) {
            console.log(`Searching through ${latestIteration.changes.length} changes in latest iteration`);
            
            for (const change of latestIteration.changes) {
                const changePath = change.item?.path;
                console.log(`Checking change: path="${changePath}", changeTrackingId=${change.changeTrackingId}`);
                
                if (changePath === filePath) {
                    console.log(`Found matching file! Using changeTrackingId: ${change.changeTrackingId}`);
                    return change.changeTrackingId;
                }
            }
        }

        // If file not found in changes, try to find it in any iteration
        console.log('File not found in latest iteration, checking all iterations...');
        for (const iteration of iterations.value) {
            if (iteration.changes) {
                for (const change of iteration.changes) {
                    if (change.item?.path === filePath) {
                        console.log(`Found file in iteration ${iteration.id}, using changeTrackingId: ${change.changeTrackingId}`);
                        return change.changeTrackingId;
                    }
                }
            }
        }

        // Fallback: use the latest iteration ID
        const fallbackId = latestIteration.id;
        console.log(`File not found in any iteration changes, using fallback changeTrackingId: ${fallbackId}`);
        return fallbackId;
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

            // Get iterations to find the correct changeTrackingId for the file
            let fileChangeTrackingId = 1; // Default fallback
            if (fileName.length > 0) {
                const normalizedFilePath = fileName.startsWith('/') ? fileName : `/${fileName}`;
                const iterations = await this.getPullRequestIterations();
                if (iterations) {
                    fileChangeTrackingId = this.getFileChangeTrackingId(iterations, normalizedFilePath);
                } else {
                    console.log('Failed to get iterations, using default changeTrackingId: 1');
                }
            } else {
                console.log('No file specified, using default changeTrackingId: 1 for general comment');
            }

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
                    changeTrackingId: fileChangeTrackingId,
                    iterationContext: {
                        firstComparingIteration: currentIteration,
                        secondComparingIteration: currentIteration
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