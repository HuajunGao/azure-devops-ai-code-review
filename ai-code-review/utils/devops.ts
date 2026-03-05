import * as tl from "azure-pipelines-task-lib/task";

// Centralized Azure DevOps REST API version used across the project.
export const ADO_API_VERSION = '7.1-preview.1';

/**
 * Returns the Azure DevOps collection (organization) name derived from the collection URI.
 */
export function getCollectionName(collectionUri?: string): string {
    const uri = collectionUri ?? tl.getVariable('System.TeamFoundationCollectionUri')!;
    return uri.replace('https://', '').replace('http://', '').split('/')[1];
}

/**
 * Returns the Build Service display name used by Azure DevOps for PR comments.
 * Example: "<ProjectName> Build Service (<OrgName>)"
 */
export function getBuildServiceName(): string {
    const project = tl.getVariable('System.TeamProject')!;
    const collectionName = getCollectionName();
    return `${project} Build Service (${collectionName})`;
}
