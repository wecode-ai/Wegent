import type { HttpClient } from './http'

export interface ShareUser {
  id: number
  user_name: string
  email?: string | null
}

export interface ShareDepartment {
  id: number
  name: string
  display_name?: string | null
}

export function createShareDirectory(client: HttpClient) {
  return {
    async searchUsers(query: string, signal?: AbortSignal) {
      const response = await client.get<{ users: ShareUser[] }>(
        `/users/search?q=${encodeURIComponent(query)}&limit=20`,
        { signal }
      )
      return response.users
    },
    async searchGroups(query: string, signal?: AbortSignal) {
      const params = new URLSearchParams({
        q: query,
        limit: '20',
        include_organization: 'true',
        include_member_counts: 'false',
      })
      const response = await client.get<{ items: ShareDepartment[] }>('/groups/search?' + params, {
        signal,
      })
      return response.items
    },
  }
}

export type ShareDirectory = ReturnType<typeof createShareDirectory>
