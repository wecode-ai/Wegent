import type { InitialIssueAssignee } from '@wegent/collaboration/platform'
import { useState, type ReactNode, type Ref } from 'react'
import type { SharedWorkspaceApi } from '@wegent/collaboration'
import type { PersonalIssuesApi } from '@/api/personalIssues'
import { IndependentIssuesContext } from './independentIssuesContext'
import { IndependentIssueDialog } from './IndependentIssueDialog'

export function IndependentIssuesProvider({
  api,
  collaborationApi,
  userId,
  selection,
  assignee,
  projectId,
  leaveRef,
  embedded,
  onSelect,
  onLogin,
  onOpenProjectIssue,
  children,
}: {
  collaborationApi?: SharedWorkspaceApi
  api: PersonalIssuesApi | null
  userId: number
  assignee?: InitialIssueAssignee
  projectId?: string
  embedded: boolean
  leaveRef: Ref<(proceed: () => void) => void>
  selection: string | null | undefined
  onSelect(selection: string | null | undefined): void
  onLogin(): void
  onOpenProjectIssue?(projectId: string, issueId: string): void
  children: ReactNode
}) {
  const [revision, setRevision] = useState(0)
  const creatingInPane = Boolean(api && selection === null && embedded)
  const editor =
    api && selection !== undefined ? (
      <IndependentIssueDialog
        key={userId}
        presentation={creatingInPane ? 'embedded' : 'dialog'}
        leaveRef={creatingInPane ? leaveRef : undefined}
        delegation={selection === null}
        initialProjectId={projectId}
        initialAssignee={assignee}
        api={api}
        collaborationApi={collaborationApi}
        userId={userId}
        issueId={selection}
        onClose={() => onSelect(undefined)}
        onOpenChildTask={issue => onSelect(issue.id)}
        onSaved={issue => {
          setRevision(value => value + 1)
          onSelect(issue?.id)
        }}
        onOpenProjectIssue={onOpenProjectIssue}
      />
    ) : null
  return (
    <IndependentIssuesContext.Provider
      value={{
        api,
        collaborationApi,
        userId,
        revision,
        editor,
        creatingInPane,
        create: () => (api ? onSelect(null) : onLogin()),
      }}
    >
      {children}
    </IndependentIssuesContext.Provider>
  )
}
