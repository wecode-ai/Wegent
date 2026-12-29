import { createContext, useContext, useSyncExternalStore } from 'react'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import type { useMobileRuntime } from '@/hooks/useMobileRuntime'
import type { LocalRuntime } from '@/services/localRuntime'
import type { ConversationItem } from '@/types/runtime'
import type { Collaboration, Project, IssueTarget, Issue } from '@/services/collaboration'
import {
  createAsyncResource,
  subscribeIdleResource,
  getIdleResourceSnapshot,
} from '../../../../packages/chat-core/src/async-resource'

export { createAsyncResource }
export type CollaborationProps = {
  userId: number
  userLabel: string
  runtime: Pick<ReturnType<typeof useMobileRuntime>, 'api' | 'devices' | 'cloudModels'>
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
      service: Collaboration
      projects: Project[]
      changed: (target: IssueTarget, updated?: Issue) => void
      onChange: (listener: (target: IssueTarget, updated?: Issue) => void) => () => void
    })
  | null
>(null)
export function useCollaboration() {
  return useContext(Context)!
}
export function useResource<T>(resource: ReturnType<typeof createAsyncResource<T>>, active = true) {
  return useSyncExternalStore(
    active ? resource.subscribe : subscribeIdleResource,
    active ? resource.getSnapshot : getIdleResourceSnapshot
  )
}
