export type Params = Record<string, unknown>
export interface AppContext {
  project: { id: string; name: string }
  user: { id: string; role: string }
  installationId: string
  version: string
  capabilities: string[]
  settings: Params
  locale: string
  theme: string
  loc?: string
  surface?: 'project' | 'issuePanel'
  issueId?: string
}
export interface DataKey {
  scope: 'project' | 'user' | 'issue'
  issueId?: string
  collection: string
  key: string
}
export type DataItem<T> = { key: string; value: T; revision: number }
export type ResourceRef = {
  type: string
  id: string
  version?: string
  locator?: string
}
type Operations<K extends string> = Record<K, <T = unknown>(params?: Params) => Promise<T>>
export interface ActionReceipt {
  id: string
  name: string
  status: 'pending' | 'succeeded' | 'conflict' | 'revoked'
}
export interface ProjectApp {
  context: AppContext
  call<T = unknown>(method: string, params?: Params): Promise<T>
  on(method: string, handler: (params: Params) => void): () => void
  close(): void
  data: {
    get<T>(input: DataKey): Promise<DataItem<T> | null>
    put<T>(input: DataKey & { value: T; revision: number }): Promise<DataItem<T>>
    delete(input: DataKey & { revision: number }): Promise<unknown>
    list<T>(
      input: Omit<DataKey, 'key'> & { cursor?: string; limit?: number },
    ): Promise<{ items: DataItem<T>[]; nextCursor?: string }>
  }
  agents: {
    invoke(input: {
      agentId: string
      title: string
      instruction: string
      input: Params
      idempotencyKey: string
    }): Promise<{ issueId: string; agentId: string }>
    invoke(input: { instruction: string; input: Params }): Promise<{ text: string; model?: string }>
  }
  resources: Operations<'listByIssue' | 'listIssues'> &
    Record<
      'link' | 'unlink',
      (input: { issueId: string; resource: ResourceRef }) => Promise<unknown>
    >
  navigation: {
    setLocation(input: { loc: string; replace?: boolean }): Promise<unknown>
  }
  issues: Operations<'get' | 'list' | 'create' | 'update' | 'transition'>
  comments: Operations<'list' | 'create'>
  files: Operations<'pick' | 'preview'>
  project: Operations<'members' | 'statuses'>
  ui: Operations<'openIssue' | 'openAssistant' | 'selectMember' | 'setDirty'>
  actions: {
    run(
      input: ({ name: string } | { event: string }) & {
        idempotencyKey: string
        key: string
        value: unknown
        revision: number
      },
    ): Promise<ActionReceipt>
    status(input: { id: string }): Promise<ActionReceipt>
  }
  connectors: {
    invoke<T = unknown>(input: {
      connection: string
      operation: string
      input: Params
      idempotencyKey?: string
      checkOnly?: boolean
    }): Promise<T>
  }
  events: Operations<'subscribe' | 'unsubscribe'>
}
export const wegent: { ready(): Promise<ProjectApp> }
