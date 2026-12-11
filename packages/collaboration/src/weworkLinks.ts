export function weworkIssueScheme(
  projectId: string,
  itemId: string,
  projectStore: 'local' | 'backend' = 'backend'
): string {
  const storePrefix = projectStore === 'local' ? 'local/' : ''
  return `wework://boards/${storePrefix}${encodeURIComponent(projectId)}/issues/${encodeURIComponent(itemId)}`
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
