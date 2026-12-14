import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import type { IssueResourceInvitation } from '@wegent/collaboration/platform'

export interface IssueRunDraft {
  resource: IssueResourceInvitation
  settings: WorkspaceStandInSettings
}

export interface IssueConversationRun {
  resource: IssueResourceInvitation
  session: IssueRunSession
  draft?: WorkspaceStandInSettings
  reset(): void
}

function sameDevice(devices: DeviceInfo[], left: string, right: string) {
  if (left === right) return true
  const aliases = getWorkbenchDeviceAliasIndex(devices)
  const index = aliases.get(left)
  return index != null && index === aliases.get(right)
}

export function resolveIssueRunTarget(
  devices: DeviceInfo[],
  environment: string | undefined,
  draft: WorkspaceStandInSettings | undefined,
  // Undefined means standalone, null means the project still needs a workspace.
  projectDevice: string | null | undefined,
  fallback: string
) {
  const fixed = environment ? devices.find(device => String(device.id) === environment) : undefined
  if (environment && (!fixed || fixed.status === 'offline')) {
    return { problem: 'unavailable', fixed } as const
  }
  if (projectDevice === null) return { problem: 'workspace', fixed } as const
  const chosen = projectDevice || draft?.executionDeviceId
  if (fixed && chosen && !sameDevice(devices, chosen, fixed.device_id)) {
    return { problem: projectDevice ? 'mismatch' : 'stale', fixed } as const
  }
  const deviceId = projectDevice || fixed?.device_id || chosen || fallback
  const keepDraft =
    !projectDevice || !draft || sameDevice(devices, deviceId, draft.executionDeviceId)
  return { deviceId, fixed, draft: keepDraft ? draft : undefined } as const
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
