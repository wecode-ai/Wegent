import type { ProjectBundle } from './bundle'

export type WorkbenchParams = Record<string, unknown>

export interface Manifest {
  projectFeed?: string
  feedCollections?: string[]
  feedImport?: boolean
  readOperations?: Record<string, string>
  actions?: {
    name: string
    event?: string
    provider: 'data.put'
    collection: string
  }[]
  issuePanel?: { title: string }
  schemaVersion: number
  dataSchemaVersion?: number
  version: string
  surface: 'project'
  runtime: 'web'
  entry: string
  protocolMajor: number
  name?: string
  summary?: string
  description?: string
  icon?: string
  required: string[]
  optional?: string[]
  settingsSchema?: WorkbenchParams
}

export interface Release {
  id: string
  appId: string
  name: string
  version: string
  manifest: Manifest
  publisher?: string | null
  summary?: string
  scanStatus?: string
  scanReport?: Record<string, unknown>
  granted: boolean
  owned: boolean
}

export interface Installation {
  id: string
  name: string
  enabled: boolean
  archived?: boolean
  canRollback?: boolean
  revision: number
  release: Release
  settings: WorkbenchParams
  approved: string[]
}

export interface WorkbenchState {
  disabled?: boolean
  modelGatewayConfigured?: boolean
  defaultInstallationId: string | null
  installations: Installation[]
  catalog: Release[]
  canManage: boolean
  invitationRef?: string
  nextCursor?: string | null
  nextCatalogCursor?: string | null
}

export interface WorkbenchFiles {
  entry: string
  files: ProjectBundle['files']
}

export interface WorkbenchSession {
  sessionId: string
  bundle?: WorkbenchFiles
  context: {
    modelGatewayConfigured?: boolean
    surface?: 'project' | 'issuePanel'
    issueId?: string
    project: { id: string; name: string }
    user: { id: string; role: string }
    installationId: string
    version: string
    settings: WorkbenchParams
    capabilities: string[]
  }
  expiresAt: string
}

export type WorkbenchClient = ReturnType<typeof createWorkbenchClient>
export type WorkbenchRuntime = Pick<WorkbenchClient, 'projectId' | 'launch' | 'call'>
export type WorkbenchRequest = <T>(path: string, init?: RequestInit) => Promise<T>

function post(body: WorkbenchParams, signal?: AbortSignal): RequestInit {
  return {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

export function createWorkbenchClient(projectId: string, request: WorkbenchRequest) {
  const path = '/api/v1/cloud-projects/' + encodeURIComponent(projectId) + '/workbenches'
  return {
    projectId,
    preview: (input: WorkbenchParams, signal?: AbortSignal) =>
      request<unknown>(path, post(input, signal)),
    async create(bundle: ProjectBundle): Promise<Release> {
      const { name, manifest, files } = bundle
      const { id, appId } = await request<{ id: string; appId: string }>(
        path,
        post({ action: 'create', name, manifest, files })
      )
      return { id, appId, name, manifest, version: manifest.version, owned: true, granted: true }
    },
    async installCreated(input: WorkbenchParams) {
      const { id } = await request<{ id: string }>(
        path,
        post({ ...input, action: 'install', minimal: true })
      )
      return id
    },
    issueLinks: (issueId: string, cursor: string | undefined, signal: AbortSignal) =>
      request<import('./IssueWorkbenchLinks').LinkPage>(
        '/api/v1/cloud-projects/' +
          encodeURIComponent(projectId) +
          '/workbench-links/' +
          encodeURIComponent(issueId) +
          (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
        { signal }
      ),
    read: (query: Record<string, string> = {}, signal?: AbortSignal) => {
      const params = new URLSearchParams(query)
      return request<WorkbenchState>(params.size ? path + '?' + params.toString() : path, {
        signal,
      })
    },
    mutate: async (input: WorkbenchParams, minimal = false) => {
      if (!minimal) return request<WorkbenchState>(path, post({ ...input, installedOnly: true }))
      await request<{ ok: true }>(path, post({ ...input, minimal: true }))
    },
    launch: (installationId: string, signal?: AbortSignal, issueId?: string, dataOnly = false) =>
      request<WorkbenchSession>(
        path + '/' + encodeURIComponent(installationId) + '/sessions',
        post({ issueId, dataOnly }, signal)
      ),
    async call(
      sessionId: string,
      method: string,
      params: WorkbenchParams,
      signal?: AbortSignal
    ): Promise<unknown> {
      const response = await request<{ result: unknown }>(
        '/api/v1/workbench-sessions/' + encodeURIComponent(sessionId) + '/operations',
        post({ method, params }, signal)
      )
      return response.result
    },
  }
}
