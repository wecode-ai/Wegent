export function weworkIssueScheme(
  projectId: string,
  itemId: string,
  projectStore: 'local' | 'backend' = 'backend'
): string {
  const storePrefix = projectStore === 'local' ? 'local/' : ''
  return `wework://boards/${storePrefix}${encodeURIComponent(projectId)}/issues/${encodeURIComponent(itemId)}`
}

export const WEWORK_DOWNLOAD_URL = 'https://github.com/wecode-ai/Wegent/releases/latest'
