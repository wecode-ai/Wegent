export function projectWebPath(
  projectId: string,
  workspaceId?: string | null,
  issueId?: string | null
) {
  const id = encodeURIComponent(projectId)
  const path = workspaceId
    ? '/collaboration/workspaces/' + encodeURIComponent(workspaceId) + '/projects/' + id
    : '/collaboration/' + id
  return issueId ? path + '/issues/' + encodeURIComponent(issueId) : path
}

export function weworkProjectScheme(
  projectId: string,
  projectStore: 'local' | 'backend' = 'backend'
) {
  return (
    'wework://boards/' + (projectStore === 'local' ? 'local/' : '') + encodeURIComponent(projectId)
  )
}

export function weworkIssueScheme(
  projectId: string,
  itemId: string,
  projectStore: 'local' | 'backend' = 'backend'
): string {
  return weworkProjectScheme(projectId, projectStore) + '/issues/' + encodeURIComponent(itemId)
}

export interface CloudIssueAddress {
  projectId: string
  issueId: string
}

export function parseCloudIssueLink(href: string): CloudIssueAddress | null {
  const match = /^cloud:\/\/projects\/([1-9]\d{0,127})\/todos\/([a-zA-Z0-9_-]{1,128})$/.exec(href)
  return match && match[0] === href ? { projectId: match[1], issueId: match[2] } : null
}

export const WEWORK_DOWNLOAD_URL = 'https://github.com/wecode-ai/Wegent/releases/latest'
