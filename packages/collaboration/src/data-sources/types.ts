import { canManageSources } from '../project-integrations/contract'
import type { CollaborationProject } from '../types'

export function canManageBackendSources(project: CollaborationProject) {
  return (
    project.project_store === 'backend' &&
    project.task_provider === 'local' &&
    canManageSources(project)
  )
}

export type SourcesApi = <T>(projectId: string, input: Record<string, unknown>) => Promise<T>
export interface Mapping {
  list: string
  key: string
  title: string
  description: string
  tags?: string
  priority?: string
  due_at?: string
  start_at?: string
}
export interface Config {
  name: string
  method: string
  url: string
  format: string
  interval: number
  enabled: boolean
  importExisting: boolean
  transform: Mapping | string
  credential?: string | null
  page?: {
    parameter: string
    next: string
    since?: string
    watermark?: string
  } | null
  extra?: string[]
  automationRuleId?: string | null
  body?: unknown
}
export interface Draft {
  id?: string
  revision?: number
  config: Config
}
export interface Source extends Pick<Config, 'name' | 'enabled'> {
  id: string
  revision: number
  interval: number
  method: string
  created: number
  queued: number
  hasFailures?: number | boolean
  running: 0 | 1
  lastRun: number | null
  report?: {
    rejected?: number
    more?: boolean
    failed?: number
    error?: string
    read: number
    baseline?: boolean
    pending?: boolean
  }
}
export type Page = { items: Source[]; more: boolean }
export function callSource(request: SourcesApi, projectId: string) {
  return <T>(action: string, data?: Record<string, unknown>) =>
    request<T>(projectId, { action, ...data })
}
export type Call = ReturnType<typeof callSource>

export interface LessonLibrary {
  list(offset: number): Promise<{ items: { id: number; name: string }[]; has_more: boolean }>
  publish(id: number, name: string, content: string): Promise<unknown>
}
