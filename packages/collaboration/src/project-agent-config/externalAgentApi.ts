import { getClientRequestCache } from '@wegent/chat-core/request-cache'
import type { ProjectChatMessage } from '@wegent/chat-core'

export type ExternalAgentRegistration = { name: string } & (
  | { type: 'worker' }
  | { type: 'a2a'; a2a: { cardUrl: string; bearerToken?: string } }
  | {
      type: 'hook'
      hook: {
        url: string
        method: string
        contentType: string
        headers: Record<string, string>
        template: string
      }
    }
)

export interface ExternalAgentRegistrationResult {
  id: string
  workerToken?: string | null
  workerEndpoint?: string
}

interface ExternalClient {
  get<T>(endpoint: string, options?: { cache: 'no-store' }): Promise<T>
  post<T>(endpoint: string, body: unknown): Promise<T>
  getCacheScope?(): unknown
}

export function createExternalAgentApi(client: ExternalClient, workerEndpoint?: string) {
  const cache = getClientRequestCache(client)
  return {
    async createExternalAgent(projectId: string, input: ExternalAgentRegistration) {
      const projectPath = `/v1/cloud-projects/${encodeURIComponent(projectId)}`
      const result = await client.post<ExternalAgentRegistrationResult>(
        `${projectPath}/external-agents`,
        input
      )
      cache.invalidate(`${projectPath}/chat-agents`)
      cache.invalidate(`${projectPath}/board-snapshot`)
      return { ...result, workerEndpoint }
    },
    checkExternalAgentConnection(projectId: string, agentId: string) {
      return client.get<{ connected: boolean }>(
        `/v1/cloud-projects/${encodeURIComponent(projectId)}/external-agents/${encodeURIComponent(agentId)}/connection`,
        { cache: 'no-store' }
      )
    },

    async cancelExternalTask(message: ProjectChatMessage) {
      const path = [message.projectId, message.sender.id, message.messageId].map(id =>
        encodeURIComponent(String(id))
      )
      await client.post(
        '/v1/cloud-projects/' +
          path[0] +
          '/external-agents/' +
          path[1] +
          '/invocations/' +
          path[2] +
          '/cancel',
        {}
      )
    },
  }
}
