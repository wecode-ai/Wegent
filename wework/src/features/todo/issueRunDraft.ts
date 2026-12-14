import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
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

/** Share only the current assignee's policy between the picker and the new conversation. */
export function createIssueRunSession(services: WorkbenchServices) {
  let currentTeam: number | undefined
  const policy = createRequestCache()
  const api = services.agentResourceApi
  return {
    local: createAsyncResource(
      'issue-local-device',
      async () => (await services.getLocalRuntimeSidebarIdentity?.())?.deviceId ?? ''
    ),
    routing(team: number, fixedRouting?: boolean) {
      if (team !== currentTeam || fixedRouting !== undefined) policy.invalidate()
      currentTeam = team
      return policy.get('routing', async () => {
        if (fixedRouting === false) return { environment: undefined, model: undefined }
        if (!api) throw new Error('Agent configuration unavailable')
        const { executionPolicy, modelPolicy } = await api.getAgent(team)
        return {
          environment:
            executionPolicy?.mode === 'fixed' ? executionPolicy.environment_id : undefined,
          model: modelPolicy?.mode === 'fixed' ? modelPolicy.model : undefined,
        }
      })
    },
    invalidate: policy.invalidate,
  }
}

export type IssueRunSession = ReturnType<typeof createIssueRunSession>
