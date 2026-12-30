import { createContext, useContext, type ReactNode } from 'react'
import type { SharedWorkspaceApi } from '@wegent/collaboration'
import type { PersonalIssuesApi } from '@/api/personalIssues'

export type IndependentIssuesContextValue = {
  api: PersonalIssuesApi | null
  collaborationApi?: SharedWorkspaceApi
  userId: number
  revision: number
  editor?: ReactNode
  creatingInPane?: boolean
  create(): void
}
export const IndependentIssuesContext = createContext<IndependentIssuesContextValue | null>(null)
export const useIndependentIssues = () => useContext(IndependentIssuesContext)
