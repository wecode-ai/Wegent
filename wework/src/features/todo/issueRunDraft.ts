import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { getRegisteredWorkbenchDevice, getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import type { IssueResourceParticipant } from '@wegent/collaboration/platform'

export interface IssueRunDraft {
  resource: IssueResourceParticipant
  settings: WorkspaceStandInSettings
}

export interface IssueConversationRun {
  resource: IssueResourceParticipant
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
  fallback: string,
  agentDefaults?: { model?: WorkspaceStandInSettings['model'] }
) {
  const fixed = environment ? getRegisteredWorkbenchDevice(devices, environment) : undefined
  const available = fixed?.status === 'offline' ? undefined : fixed
  // A personal delegation can replace either default. A device change starts a new model choice.
  if (agentDefaults) {
    return {
      deviceId: draft?.executionDeviceId || available?.device_id || fallback,
      draft,
      defaultModel: !draft && (!environment || available) ? agentDefaults.model : undefined,
    } as const
  }
  if (environment && !available) return { problem: 'unavailable', fixed } as const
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
  resource: IssueResourceParticipant
) {
  return draft &&
    draft.resource.kind === resource.kind &&
    draft.resource.id === resource.id &&
    draft.resource.team_id === resource.team_id
    ? draft.settings
    : undefined
}

/** Coalesce in-flight reads, but always recheck the Agent when starting a conversation. */
export function createIssueRunSession(services: WorkbenchServices) {
  const api = services.agentResourceApi
  async function readRouting(team: number, kind: IssueResourceParticipant['kind']) {
    if (!api) throw new Error('Agent configuration unavailable')
    const routing =
      kind === 'agent' ? await api.getIssueAgentRouting(team) : await api.getAgent(team)
    const { executionPolicy, modelPolicy } = routing
    return {
      offers: 'offers' in routing ? routing.offers : undefined,
      environment: executionPolicy?.mode === 'fixed' ? executionPolicy.environment_id : undefined,
      model: modelPolicy?.mode === 'fixed' ? modelPolicy.model : undefined,
    }
  }
  const pending = new Map<string, ReturnType<typeof readRouting>>()
  return {
    local: createAsyncResource(
      'issue-local-device',
      async () => (await services.getLocalRuntimeSidebarIdentity?.())?.deviceId ?? ''
    ),
    routing(team: number, kind: IssueResourceParticipant['kind']) {
      // A group leader and an independently delegated Agent can share a Team id.
      const key = `${kind}:${team}`
      const current = pending.get(key)
      if (current) return current
      const request = readRouting(team, kind).finally(() => pending.delete(key))
      pending.set(key, request)
      return request
    },
  }
}

export type IssueRunSession = ReturnType<typeof createIssueRunSession>

// Never substitute a device address or a model reference for a scoped grant.
export function offeredRunInput(
  message: string,
  offers: import('@/api/agentResources').IssueAgentOffers,
  device: DeviceInfo | null,
  model: WorkspaceStandInSettings['model']
): import('@/api/agentResources').AgentRunInput | undefined {
  const { offered_device: runner, offered_model: provider } = offers
  if (!runner && !provider) return
  if (!runner && device?.status !== 'online') return
  if (!provider && (model?.source !== 'cloud' || !model.cloud_model)) return
  return {
    message,
    ...(runner ? { device_grant_id: runner.grant_id } : { device_id: device?.device_id }),
    ...(provider
      ? { model_grant_id: provider.grant_id }
      : { model: model?.cloud_model ?? undefined }),
  }
}
