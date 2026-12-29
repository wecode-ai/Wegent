import type {
  ConversationItem,
  DeviceInfo,
  ModelOptions,
  RuntimeTaskAddress,
} from '@/types/runtime'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'

import type { RunnerModelIdentity } from '../../../packages/collaboration/src/agent-form/runnerRouting'

// Keep executor-owned fields intact when updating the mobile form subset.
export interface AssistantExecutionSettings {
  enabled: boolean
  preferences?: string
  selfLearningEnabled?: boolean
  selfLearningModel?: { model: RunnerModelIdentity; modelOptions?: ModelOptions }
  prompt: string
  model?: RunnerModelIdentity | null
  workspace?: {
    projectKey: string
    executionMode: 'current_workspace' | 'git_worktree'
    branch?: string | null
  } | null
  connections?: { providerId: string; [key: string]: unknown }[]
  collaboration?: {
    enabled: boolean
    allProjects: boolean
    projects: unknown[]
    [key: string]: unknown
  }
  taskPermissions?: { permissionMode: string; [key: string]: unknown }
  [key: string]: unknown
}

export interface AssistantRoleSettings extends AssistantExecutionSettings {
  previousExecutionDevices?: string[]
  id: string
  name: string
  executionDeviceId: string
  version: number
}

export interface PersonalStandInSettings {
  userId: number
  executionDeviceId: string
  version: number
  primary?: AssistantExecutionSettings
  roles: AssistantRoleSettings[]
  [key: string]: unknown
}

export interface AssistantConfigurationProposal {
  id: string
  summary: string
  roleId?: string | null
  status: 'pending' | 'accepted' | 'rejected'
  settings: PersonalStandInSettings
  training?: {
    before: string
    after: string
    cases: Array<{ id: string; scene: string; actual?: string; expected: string }>
    evaluation: Array<{
      caseId: string
      baseline: string
      candidate: string
      reason: string
      confirmationReason?: string
    }>
  }
}

export interface PersonalAssistantAccount {
  revision: string
  retiredRoleIds: string[]
  definitions: Array<{
    roleId: string
    team?: { metadata: { displayName?: string } }
    bot: {
      metadata: { displayName?: string }
      spec?: { execution_policy?: { environment_id?: string } }
    }
    ghost: { spec: { systemPrompt: string } }
  }>
}

export function newMobileAssistantRole(deviceId: string, id: string): AssistantRoleSettings {
  return {
    id,
    name: '',
    enabled: false,
    prompt: '',
    executionDeviceId: deviceId,
    version: 0,
    collaboration: {
      enabled: false,
      allProjects: true,
      projects: [],
      excludedProjects: [],
      tags: [],
      policy: { automatic: true, askBeforeAct: true, immediate: true },
    },
  }
}

export interface MobileAssistant {
  id: string
  name: string
  deviceId: string
  ownerId: number
  definitionPrompt?: string
  settings?: PersonalStandInSettings['primary'] | PersonalStandInSettings['roles'][number]
}

export interface AssistantDefinitionInput {
  roleId: string
  name: string
  prompt: string
  executionDeviceId?: string
}

export function assistantDefinitions(
  account: PersonalAssistantAccount
): AssistantDefinitionInput[] {
  return account.definitions.map(({ roleId, team, bot, ghost }) => ({
    roleId,
    name: team?.metadata.displayName ?? bot.metadata.displayName ?? '',
    prompt: ghost.spec.systemPrompt,
    executionDeviceId: bot.spec?.execution_policy?.environment_id,
  }))
}

export function indexAssistantDevices(devices: DeviceInfo[]) {
  const index = new Map<string, DeviceInfo>()
  for (const device of devices) {
    for (const id of [device.device_id, device.execution_target_id])
      if (id && !index.has(id)) index.set(id, device)
  }
  return index
}

export function findAssistantDevice(devices: DeviceInfo[], deviceId: string) {
  return devices.find(
    device => device.device_id === deviceId || device.execution_target_id === deviceId
  )
}

export function assistantDeviceWritable(device?: DeviceInfo): boolean {
  if (!device || device.status === 'offline') return false
  return (
    isPhoneLocalDeviceId(device.device_id) ||
    device.device_type === 'cloud' ||
    device.device_type === 'remote'
  )
}

export function canReadAssistantDevice(device?: DeviceInfo): boolean {
  return (
    assistantDeviceWritable(device) ||
    Boolean(
      device &&
      device.status !== 'offline' &&
      device.device_type === 'app' &&
      device.runtime_features?.remoteTaskAccess?.version === 1 &&
      device.runtime_features.remoteTaskAccess.enabled
    )
  )
}

export function assistantConversationRole(
  address: RuntimeTaskAddress,
  ownerId: number
): string | null {
  const origin = address.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (
    origin?.userId !== ownerId ||
    origin.deviceId !== address.deviceId ||
    origin.publicConversation === true ||
    origin.cloudProjectId ||
    origin.loopItemId
  )
    return null
  const roleId = typeof origin.standInId === 'string' ? origin.standInId : '@primary'
  const identity = `stand-in-chat-${ownerId}-${roleId === '@primary' ? 'primary' : `role-${roleId}`}`
  if (
    origin.type === 'stand_in_identity' &&
    origin.initiatedBy === 'stand_in_identity' &&
    origin.runtimeTaskId === address.taskId &&
    (address.taskId === identity || origin.conversationIdentityTaskId === identity)
  )
    return roleId
  const source = origin.sourceTaskId
  const sessionPrefix = `${identity}-session-`
  if (
    origin.type === 'stand_in_task' &&
    origin.initiatedBy === 'stand_in' &&
    typeof source === 'string' &&
    (source === identity ||
      (source.startsWith(sessionPrefix) &&
        /^[a-f0-9]{64}$/.test(source.slice(sessionPrefix.length))))
  )
    return roleId
  return null
}

export function assistantConversationItem(
  address: RuntimeTaskAddress,
  title: string,
  deviceName: string
): ConversationItem {
  return {
    address,
    title,
    deviceName,
    projectName: null,
    sourceWorkspacePath: address.workspacePath ?? '',
    updatedAt: Date.now(),
    running: false,
  }
}

export const assistantRoleKey = (deviceId: string, roleId: string) =>
  JSON.stringify([deviceId, roleId])

export function projectAssistantHome(
  assistants: readonly MobileAssistant[],
  conversations: ReadonlyArray<{ roleId: string; item: ConversationItem }>,
  ownerId: number
) {
  const defaults = assistants.filter(assistant => assistant.id === '@primary')
  const primary = defaults.find(assistant => assistant.ownerId === ownerId) ?? defaults[0]
  const roles = new Map(
    assistants.map(assistant => [assistantRoleKey(assistant.deviceId, assistant.id), assistant])
  )
  let primaryConversation: ConversationItem | undefined
  const otherConversations: Array<{ assistant: MobileAssistant; item?: ConversationItem }> = []
  const withHistory = new Set<MobileAssistant>()

  // Directory snapshots already order conversations by most recent activity.
  for (const { roleId, item } of conversations) {
    const assistant = roles.get(assistantRoleKey(item.address.deviceId, roleId))
    if (!assistant) continue
    if (assistant === primary) primaryConversation ??= item
    else {
      withHistory.add(assistant)
      otherConversations.push({ assistant, item })
    }
  }
  for (const assistant of assistants) {
    if (assistant !== primary && !withHistory.has(assistant)) otherConversations.push({ assistant })
  }
  return { primary, primaryConversation, otherConversations }
}
