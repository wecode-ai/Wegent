export function taskShareProjectPreference(
  apiBaseUrl: string | null | undefined,
  userId: number | string,
  sourceProjectKey: string
) {
  const key = `wework.task-share-project:${JSON.stringify([apiBaseUrl, userId, sourceProjectKey])}`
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
