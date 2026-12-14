import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import type { IssueResourceInvitation } from '@wegent/collaboration/platform'

export interface IssueRunDraft {
  resource: IssueResourceInvitation
  settings: WorkspaceStandInSettings
}

export function selectedIssueRun(
  draft: IssueRunDraft | undefined,
  resource?: IssueResourceInvitation | null
) {
  return draft && draft.resource.kind === resource?.kind && draft.resource.id === resource.id
    ? draft.settings
    : undefined
}
