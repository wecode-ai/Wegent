import { ApiError, createHttpClient } from '@/api/http'
import {
  disconnectWegentConnector,
  hasPersonalCredentials,
  saveWegentConnectorCredentials,
  type WegentConnectorApp,
} from './connectorApps'

export interface AssistantConnectorOffer {
  piece: string
  name: string
  description: string
  version: string
  revision?: string
  available: boolean
  auth_type: 'none' | 'bearer'
  tools: {
    name: string
    title?: string
    description: string
    watch?: AssistantConnectorWatch['mode']
  }[]
}

export interface AssistantConnectorWatch {
  name: string
  description: string
  mode?: 'updated' | 'added' | 'added_or_updated'
  input_schema: {
    properties: Record<
      string,
      {
        type: string
        description?: string
        pattern?: string
        maxLength?: number
        minimum?: number
        maximum?: number
      }
    >
    required?: string[]
  }
}

export interface AssistantConnector {
  piece: string
  version: string
  tools: string[]
  titles?: Record<string, string>
  watches: AssistantConnectorWatch[]
  app: WegentConnectorApp
}

export const ASSISTANT_CONNECTOR_PAGE_SIZE = 20

/** Private installations are scoped to one assistant, outside the global app catalog. */
export function createAssistantConnectorClient(
  apiBaseUrl: string,
  assistantId: string,
  getToken: () => string | null,
  account?: AbortSignal
) {
  function token() {
    const current = !account?.aborted && getToken()
    if (!current) throw new ApiError('Account unavailable', 401)
    return current
  }
  const client = createHttpClient({
    baseUrl: apiBaseUrl,
    getToken: token,
    signal: account,
    redirectOnUnauthorized: false,
    sensitive: true,
  })
  const owner = { assistant_id: assistantId }
  return {
    search(query: string, offset: number, signal: AbortSignal) {
      return client.post<{ items: AssistantConnectorOffer[]; total: number }>(
        '/assistant-connectors/search',
        { query, offset },
        { signal }
      )
    },
    async list(signal: AbortSignal, includeWatches: boolean) {
      const { items } = await client.post<{ items: AssistantConnector[] }>(
        '/assistant-connectors/list',
        includeWatches ? { ...owner, include_watches: true } : owner,
        { signal }
      )
      return { items: new Map(items.map(item => [item.piece, item])), includeWatches }
    },
    install({ piece, version, revision }: AssistantConnectorOffer, tools: string[]) {
      if (!revision) throw new ApiError('Offer changed', 409)
      return client.post<AssistantConnector>('/assistant-connectors/install', {
        ...owner,
        piece,
        version,
        revision,
        tools,
      })
    },
    remove(slug: string) {
      return client.post<{ removed: true }>('/assistant-connectors/remove', { ...owner, slug })
    },
    disconnect(slug: string) {
      return disconnectWegentConnector(apiBaseUrl, token(), slug)
    },
    saveCredentials(app: WegentConnectorApp, fields: Record<string, string>) {
      if (!hasPersonalCredentials(app)) throw new ApiError('Credential fields changed', 409)
      return saveWegentConnectorCredentials(
        apiBaseUrl,
        token(),
        app.slug,
        app.credential_revision,
        fields
      )
    },
  }
}

export type AssistantConnectorClient = ReturnType<typeof createAssistantConnectorClient>
