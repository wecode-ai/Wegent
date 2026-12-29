import type { Attachment, RuntimeTaskAddress } from '@/types/api'

type TodoViewState = 'inbox' | 'backlog' | 'started' | 'review' | 'completed'

export type TodoPrincipalType = 'unassigned' | 'human' | 'ai'

export interface TodoPrincipal {
  type: TodoPrincipalType
  id?: string
  name?: string
}

export interface TodoWorkType {
  key: string
  name: string
  dependsOn: string[]
  defaultAssignee: TodoPrincipal
}

export interface TodoWorkflowStatus {
  key: TodoViewState
  name: string
}

export interface TodoWorkflowConfig {
  version: 1
  statuses: TodoWorkflowStatus[]
  workTypes: TodoWorkType[]
}

export interface LocalWorkItem {
  id: string
  projectId: number
  parentId?: string
  title: string
  objective: string
  description: string
  state: TodoViewState
  workTypeKey?: string
  workTypeSnapshot?: TodoWorkType
  assignee: TodoPrincipal
  collaborators: TodoPrincipal[]
  confirmer?: TodoPrincipal
  blocker: string
  nextAction: string
  priority: 'none' | 'low' | 'normal' | 'high' | 'urgent'
  dueDate?: string
  attachments: Attachment[]
  runtimeRefs: RuntimeTaskAddress[]
  events: TodoWorkItemEvent[]
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface TodoWorkItemEvent {
  id: string
  type: 'created' | 'updated' | 'run-linked' | 'confirmed'
  summary: string
  createdAt: string
}

const STORE_PREFIX = 'wework:todo:work-items'
const WORKFLOW_PREFIX = 'wework:todo:workflow'

function scope(userId: number | undefined): string {
  return String(userId ?? 'local').replace(/[^a-zA-Z0-9_-]/g, '_')
}

function storageKey(userId: number | undefined): string {
  return `${STORE_PREFIX}:${scope(userId)}`
}

function migrateLegacyDrafts(userId: number | undefined): LocalWorkItem[] {
  try {
    const legacyKey = `wework:todo:drafts:${userId ?? 'local'}`
    const drafts = JSON.parse(window.localStorage.getItem(legacyKey) ?? '[]') as Array<{
      id: string
      projectId: number
      state: TodoViewState
      title: string
      markdown?: string
      goal?: string
      priority?: LocalWorkItem['priority']
      assignee?: TodoPrincipalType
      dueDate?: string
      attachments?: Attachment[]
      createdAt: string
      updatedAt: string
    }>
    if (!Array.isArray(drafts) || drafts.length === 0) return []
    const items = drafts.map(
      (draft): LocalWorkItem => ({
        id: draft.id,
        projectId: draft.projectId,
        state: draft.state,
        title: draft.title,
        description: draft.markdown ?? '',
        objective: draft.goal ?? '',
        priority: draft.priority ?? 'none',
        assignee: { type: draft.assignee ?? 'unassigned' },
        collaborators: [],
        blocker: '',
        nextAction: '',
        dueDate: draft.dueDate,
        attachments: draft.attachments ?? [],
        runtimeRefs: [],
        events: [
          {
            id: createLocalWorkItemId(),
            type: 'created',
            summary: 'Migrated from local draft',
            createdAt: draft.createdAt,
          },
        ],
        sortOrder: 0,
        createdAt: draft.createdAt,
        updatedAt: draft.updatedAt,
      })
    )
    window.localStorage.setItem(storageKey(userId), JSON.stringify(items))
    window.localStorage.removeItem(legacyKey)
    return items
  } catch {
    return []
  }
}

export function loadLocalWorkItems(userId: number | undefined): LocalWorkItem[] {
  try {
    const raw = window.localStorage.getItem(storageKey(userId))
    if (!raw) return migrateLegacyDrafts(userId)
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.map(normalizeWorkItem) : []
  } catch {
    return []
  }
}

export async function hydrateLocalWorkItems(userId: number | undefined): Promise<LocalWorkItem[]> {
  return loadLocalWorkItems(userId)
}

export function saveLocalWorkItems(userId: number | undefined, items: LocalWorkItem[]): void {
  const contents = JSON.stringify(items)
  window.localStorage.setItem(storageKey(userId), contents)
}

export function createLocalWorkItemId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `todo-${Date.now()}-${Math.random().toString(36).slice(2)}`
  )
}

function normalizeWorkItem(item: LocalWorkItem): LocalWorkItem {
  return {
    ...item,
    assignee: item.assignee ?? { type: 'unassigned' },
    collaborators: item.collaborators ?? [],
    blocker: item.blocker ?? '',
    nextAction: item.nextAction ?? '',
    attachments: item.attachments ?? [],
    runtimeRefs: item.runtimeRefs ?? [],
    events: item.events ?? [],
    sortOrder: item.sortOrder ?? 0,
    workTypeSnapshot: item.workTypeSnapshot
      ? {
          ...item.workTypeSnapshot,
          dependsOn: item.workTypeSnapshot.dependsOn ?? [],
          defaultAssignee: item.workTypeSnapshot.defaultAssignee ?? { type: 'unassigned' },
        }
      : undefined,
  }
}

export function saveTodoWorkflow(projectId: number, config: TodoWorkflowConfig): void {
  window.localStorage.setItem(`${WORKFLOW_PREFIX}:${projectId}`, JSON.stringify(config))
}
