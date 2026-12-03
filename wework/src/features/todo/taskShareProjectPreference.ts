export function taskShareProjectPreference(
  apiBaseUrl: string | null | undefined,
  userId: number | string,
  executionDeviceId: string,
  sourceProjectKey: string
) {
  const key = `wework.task-share-project:${JSON.stringify([
    apiBaseUrl,
    String(userId),
    executionDeviceId,
    sourceProjectKey,
  ])}`
  return {
    read(): string {
      try {
        return localStorage.getItem(key) ?? ''
      } catch {
        return ''
      }
    },
    save(projectId: string) {
      try {
        if (projectId) localStorage.setItem(key, projectId)
        else localStorage.removeItem(key)
      } catch {
        // The current selection remains usable when preferences cannot be persisted.
      }
    },
  }
}
