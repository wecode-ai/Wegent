import { createContext, useContext, useSyncExternalStore } from 'react'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import type { useMobileRuntime } from '@/hooks/useMobileRuntime'
import type { LocalRuntime } from '@/services/localRuntime'
import type { ConversationItem } from '@/types/runtime'
import {
  createCollaboration,
  type Collaboration,
  type Project,
  type IssueTarget,
} from '@/services/collaboration'
import { CollaborationServiceContext } from '../workspaceContext'
import {
  createAsyncResource,
  subscribeIdleResource,
  getIdleResourceSnapshot,
} from '../../../../packages/chat-core/src/async-resource'

export { createAsyncResource }

// Each immutable catalog belongs to one source and one connection.
const projectIndexes = new WeakMap<readonly Project[], Map<string, Project>>()
export function projectInCatalog(projects: readonly Project[] | undefined, id: string) {
  if (!projects) return null
  let index = projectIndexes.get(projects)
  if (!index) {
    index = new Map()
    for (const project of projects) index.set(project.id, project)
    projectIndexes.set(projects, index)
  }
  return index.get(id) ?? null
}
export type CollaborationProps = {
  userId: number
  userLabel: string
  runtime: Pick<
    ReturnType<typeof useMobileRuntime>,
    'api' | 'devices' | 'cloudModels' | 'cloudConnected'
  >
  phone: LocalRuntime | null
  onLogin: () => void
  openTask: (task: ConversationItem) => void
}
export type AgentChoice = { id: number; name: string }
export type Routes = {
  overview: undefined
  pendingDetail: { id: string; history: boolean }
  project: { project: Project }
  issue: IssueTarget & { rootCommentId?: string }
  compose: { project?: Project; agent?: AgentChoice } | undefined
}
export type Screen<T extends keyof Routes> = NativeStackScreenProps<Routes, T>
export type Navigation = Screen<'overview'>['navigation']
export const Context = createContext<
  | (CollaborationProps & {
      localReady: boolean
      cloudReady: boolean
      service: Collaboration
      projects: Project[]
      changed: Collaboration['changed']
      onChange: Collaboration['onChange']
    })
  | null
>(null)
export function useCollaborationService() {
  return useContext(CollaborationServiceContext)!(createCollaboration)
}
export function useCollaboration() {
  return useContext(Context)!
}
export function useCurrentProject(selected?: Project | null, projectId = selected?.id) {
  const { service, localReady, cloudReady } = useCollaboration()
  const local = selected?.project_store === 'local'
  const ready = local ? localReady : cloudReady
  const catalog = local ? service.localProjects : service.cloudProjects
  const projects = useResource(catalog, ready && !!projectId)
  const project =
    projectId && projects.status === 'ready' ? projectInCatalog(projects.data, projectId) : null
  return { local, ready, catalog, projects, project }
}
export function useResource<T>(resource: ReturnType<typeof createAsyncResource<T>>, active = true) {
  return useSyncExternalStore(
    active ? resource.subscribe : subscribeIdleResource,
    active ? resource.getSnapshot : getIdleResourceSnapshot
  )
}
