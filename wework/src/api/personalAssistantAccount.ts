import { createAccountObserver } from './assistantChatDirectory'
import { runnerModelIdentity, type RunnerModelIdentity } from '@wegent/collaboration'
import type { HttpClient } from './http'
import type {
  PersonalStandInSettings,
  StandInChannelTaskPolicy,
  StandInHandlingPolicy,
  StandInIdentity,
  StandInRole,
  StandInTaskPermissions,
} from './personalStandIn'

interface ResourceRef {
  name: string
  namespace: string
}

interface AssistantTeamMember {
  botRef: ResourceRef
  role?: string
  requireConfirmation?: boolean
}

type AssistantModelSettings = Pick<StandInIdentity, 'model' | 'modelOptions'>

export interface PersonalAssistantDefinitionSettings extends AssistantModelSettings {
  enabled?: boolean
  preferences?: string
  goalMode?: boolean
  selfLearningEnabled?: boolean
  collaborationPolicy?: StandInHandlingPolicy
  calendarPolicy?: StandInHandlingPolicy
  channelTaskPolicy?: StandInChannelTaskPolicy
  reviewModel?: AssistantModelSettings
  selfLearningModel?: AssistantModelSettings
}

export interface PersonalAssistantDefinition {
  roleId: string
  stopped?: boolean
  stopPending?: boolean
  startPending?: boolean
  executionDeviceHistory?: string[]
  stoppedDeviceIds?: string[]
  activationPendingDeviceIds?: string[]
  taskPermissions?: StandInTaskPermissions
  settings?: PersonalAssistantDefinitionSettings
  team?: {
    metadata: ResourceRef & { displayName?: string }
    spec: { collaborationModel: string; members: AssistantTeamMember[] }
  }
  bot: {
    spec?: {
      shellRef?: { name: string }
      execution_policy?: { mode: string; environment_id?: string }
      model_policy?: { mode: string; model?: RunnerModelIdentity }
    }
    metadata: ResourceRef & { displayName?: string }
  }
  ghost: { spec: { systemPrompt: string } }
  members?: Array<{
    member: AssistantTeamMember
    bot: PersonalAssistantDefinition['bot']
    ghost: PersonalAssistantDefinition['ghost']
  }>
}

export interface PersonalAssistantDefinitionInput {
  roleId: string
  stopped?: boolean
  stopPending?: boolean
  startPending?: boolean
  stoppedDeviceIds?: string[]
  activationPendingDeviceIds?: string[]
  name: string
  prompt: string
  executionDeviceId?: string
  model?: RunnerModelIdentity | null
  taskPermissions?: StandInTaskPermissions
  settings?: PersonalAssistantDefinitionSettings
}

export type AssistantGroupVisibility = 'owners' | 'private'

export type PersonalAssistantAccount = {
  revision: string
  groupVisibility?: AssistantGroupVisibility
  retiredRoleIds: string[]
  definitions: PersonalAssistantDefinition[]
  stopIntents?: PersonalAssistantStopIntent[]
  stopIntentGenerations?: Record<string, string>
} & (
  | { defaultTeamRef: ResourceRef; defaultBotRef?: never }
  | { defaultBotRef: ResourceRef; defaultTeamRef?: never }
)

export interface PersonalAssistantStopIntent {
  deviceId: string
  requestId: string
  expectedVersion?: number
}

interface AccountResponse {
  assistant: PersonalAssistantAccount | null
}

function readAssistantAccount(response: AccountResponse): PersonalAssistantAccount | null {
  const account = response?.assistant
  if (account === null) return null
  const reference = account?.defaultTeamRef ?? account?.defaultBotRef
  if (
    !account ||
    !reference?.name ||
    !reference.namespace ||
    typeof account.revision !== 'string' ||
    (account.groupVisibility !== undefined &&
      account.groupVisibility !== 'owners' &&
      account.groupVisibility !== 'private') ||
    !Array.isArray(account.retiredRoleIds) ||
    !Array.isArray(account.definitions) ||
    account.definitions.some(
      definition =>
        !definition?.roleId ||
        (Boolean(account.defaultTeamRef) && !definition.team?.metadata?.name) ||
        !definition.bot?.metadata?.name ||
        typeof definition.ghost?.spec?.systemPrompt !== 'string'
    )
  ) {
    throw new Error('Cloud personal assistant response contains an incomplete definition')
  }
  return account
}

export function assistantDefinitionName(definition: PersonalAssistantDefinition) {
  return definition.team?.metadata.displayName ?? definition.bot.metadata.displayName
}

export function assistantNativeModel(model: RunnerModelIdentity | null | undefined) {
  if (!model || model.source === 'cloud' || model.cloud_model) return
  return runnerModelIdentity({ ...model, source: 'native' })
}

function initializationModel(
  identity: Pick<NonNullable<PersonalStandInSettings['primary']>, 'model' | 'teamRef'> | undefined,
  device?: string
) {
  const model = device && !identity?.teamRef ? assistantNativeModel(identity?.model) : undefined
  return model ? { model } : {}
}

export function assistantDefinitionInput(
  definition: PersonalAssistantDefinition
): PersonalAssistantDefinitionInput {
  return {
    roleId: definition.roleId,
    name: assistantDefinitionName(definition) ?? '',
    prompt: definition.ghost.spec.systemPrompt,
    executionDeviceId: definition.bot.spec?.execution_policy?.environment_id,
  }
}

function portableModelSettings(settings: AssistantModelSettings | undefined) {
  const model = settings?.model
  const options = settings?.modelOptions
  const cloud = model?.cloud_model
  const reasoning = options?.reasoning
  const speed = options?.speed
  return {
    ...(model && {
      model: {
        runtime: model.runtime,
        provider: model.provider,
        model_id: model.model_id,
        ...(model.source && { source: model.source }),
        ...(cloud &&
          model.source === 'cloud' && {
            cloud_model: {
              name: cloud.name,
              type: cloud.type,
              namespace: cloud.namespace,
              resource_user_id: cloud.resource_user_id,
            },
          }),
      },
    }),
    ...((reasoning || speed) && {
      modelOptions: { ...(reasoning && { reasoning }), ...(speed && { speed }) },
    }),
  }
}

function portablePolicy(policy: StandInHandlingPolicy): StandInHandlingPolicy {
  return {
    automatic: policy.automatic,
    askBeforeAct: policy.askBeforeAct,
    ...(policy.immediate !== undefined && { immediate: policy.immediate }),
    ...(policy.sessionStrategy !== undefined && { sessionStrategy: policy.sessionStrategy }),
  }
}

export function assistantPortableSettings(
  assistant: StandInIdentity | StandInRole | undefined
): PersonalAssistantDefinitionSettings | undefined {
  if (!assistant) return undefined
  const collaborationPolicy = assistant.collaboration?.policy
  const calendarPolicy = assistant.calendar?.policy
  return {
    enabled: assistant.enabled,
    ...(assistant.preferences !== undefined && { preferences: assistant.preferences }),
    ...(assistant.goalMode !== undefined && { goalMode: assistant.goalMode }),
    ...(assistant.selfLearningEnabled !== undefined && {
      selfLearningEnabled: assistant.selfLearningEnabled,
    }),
    ...(collaborationPolicy && { collaborationPolicy: portablePolicy(collaborationPolicy) }),
    ...(calendarPolicy && { calendarPolicy: portablePolicy(calendarPolicy) }),
    ...(assistant.channelTaskPolicy && { channelTaskPolicy: assistant.channelTaskPolicy }),
    ...portableModelSettings(assistant),
    ...(assistant.reviewModel && { reviewModel: portableModelSettings(assistant.reviewModel) }),
    ...(assistant.selfLearningModel && {
      selfLearningModel: portableModelSettings(assistant.selfLearningModel),
    }),
  }
}

export function assistantDefinitionInputs(
  name: string,
  settings?: PersonalStandInSettings,
  defaultDevice?: string
): PersonalAssistantDefinitionInput[] {
  // A device profile can predate its account. Import its definition without granting permissions.
  const primaryDevice = settings?.executionDeviceId ?? defaultDevice
  return [
    {
      roleId: '@primary',
      name,
      prompt: settings?.primary?.prompt ?? '',
      executionDeviceId: primaryDevice,
      ...initializationModel(settings?.primary, primaryDevice),
    },
    ...(settings?.roles ?? []).map(role => ({
      executionDeviceId: role.executionDeviceId,
      roleId: role.id,
      name: role.name,
      prompt: role.prompt,
      ...initializationModel(role, role.executionDeviceId),
    })),
  ]
}

export function createPersonalAssistantAccountApi(client: HttpClient) {
  const accounts = createAccountObserver()
  let nextReadId = 0
  let lastReadId = 0
  let nextMutationId = 0
  let lastPublishedMutationId = 0
  let lastPublishedStopId = 0
  let lastPublishedRevision: string | undefined
  const publishIfLatest = (
    mutationId: number,
    assistant: PersonalAssistantAccount,
    isStop = false
  ) => {
    if (isStop) {
      if (
        mutationId < lastPublishedStopId ||
        (mutationId < lastPublishedMutationId && assistant.revision !== lastPublishedRevision)
      ) {
        return
      }
      lastPublishedStopId = mutationId
      lastPublishedMutationId = Math.max(lastPublishedMutationId, mutationId)
    } else {
      if (mutationId < lastPublishedMutationId) return
      lastPublishedMutationId = mutationId
    }
    lastPublishedRevision = assistant.revision
    accounts.receive(assistant)
    publishPersonalAssistantAccount(assistant, api)
  }
  const api = {
    subscribeAccounts: accounts.subscribe,
    async get(signal?: AbortSignal) {
      const readId = ++nextReadId
      const mutation = lastPublishedMutationId
      const account = readAssistantAccount(
        await client.get<AccountResponse>('/v1/personal-assistant', { signal })
      )
      if (!signal?.aborted && mutation === lastPublishedMutationId && readId > lastReadId) {
        lastReadId = readId
        accounts.receive(account)
      }
      return account
    },
    async initialize(name: string, settings?: PersonalStandInSettings, defaultDevice?: string) {
      const mutationId = ++nextMutationId
      const assistant = readAssistantAccount(
        await client.post<AccountResponse>('/v1/personal-assistant', {
          definitions: assistantDefinitionInputs(name, settings, defaultDevice),
        })
      )
      if (!assistant) throw new Error('Personal assistant initialization returned no definition')
      publishIfLatest(mutationId, assistant)
      return assistant
    },
    async updateGroupVisibility(revision: string, groupVisibility: AssistantGroupVisibility) {
      const assistant = readAssistantAccount(
        await client.patch<AccountResponse>('/v1/personal-assistant', { revision, groupVisibility })
      )
      if (!assistant || (assistant.groupVisibility ?? 'owners') !== groupVisibility)
        throw new Error('Personal assistant group visibility was not confirmed')
      // The account editor accepts this revision. No project roster or device changed.
      return assistant
    },
    async updateDefinitions(
      revision: string,
      definitions: PersonalAssistantDefinitionInput[],
      retireRoleId?: string
    ) {
      const mutationId = ++nextMutationId
      const assistant = readAssistantAccount(
        await client.patch<AccountResponse>('/v1/personal-assistant', {
          revision,
          desired: { definitions },
          ...(retireRoleId ? { retireRoleId } : {}),
        })
      )
      if (!assistant) throw new Error('Personal assistant definition was not returned')
      publishIfLatest(mutationId, assistant)
      return assistant
    },
    async updateStopIntent(
      deviceId: string,
      operation: 'mark' | 'clear',
      requestId: string,
      expectedRequestId?: string | null,
      expectedVersion?: number
    ) {
      const mutationId = ++nextMutationId
      const { assistant } = await client.patch<AccountResponse>('/v1/personal-assistant', {
        stopIntent: {
          deviceId,
          operation,
          requestId,
          ...(operation === 'mark'
            ? { expectedRequestId: expectedRequestId ?? null, expectedVersion }
            : {}),
        },
      })
      if (!assistant) throw new Error('Personal assistant stop state was not returned')
      publishIfLatest(mutationId, assistant, true)
      return assistant
    },
  }
  return api
}

type AccountListener = (account: PersonalAssistantAccount, source?: object) => void
const accountListeners = new Set<AccountListener>()

export function subscribePersonalAssistantAccount(listener: AccountListener) {
  accountListeners.add(listener)
  return () => {
    accountListeners.delete(listener)
  }
}

export function publishPersonalAssistantAccount(
  account: PersonalAssistantAccount,
  source?: object
) {
  for (const listener of accountListeners) listener(account, source)
}
