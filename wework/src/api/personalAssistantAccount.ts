import { runnerModelIdentity, type RunnerModelIdentity } from '@wegent/collaboration'
import type { HttpClient } from './http'
import type { PersonalStandInSettings } from './personalStandIn'

interface ResourceRef {
  name: string
  namespace: string
}

interface AssistantTeamMember {
  botRef: ResourceRef
  role?: string
  requireConfirmation?: boolean
}

export interface PersonalAssistantDefinition {
  roleId: string
  team?: {
    metadata: ResourceRef & { displayName?: string }
    spec: { collaborationModel: string; members: AssistantTeamMember[] }
  }
  bot: {
    spec?: {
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

export type PersonalAssistantAccount = {
  revision: string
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

export interface AssistantDefinitionInput {
  roleId: string
  name: string
  prompt: string
  executionDeviceId?: string
  model?: RunnerModelIdentity | null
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

export function assistantDefinitionInputs(
  name: string,
  settings?: PersonalStandInSettings,
  defaultDevice?: string
): AssistantDefinitionInput[] {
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
    publishPersonalAssistantAccount(assistant, api)
  }
  const api = {
    async get(signal?: AbortSignal) {
      return readAssistantAccount(
        await client.get<AccountResponse>('/v1/personal-assistant', { signal })
      )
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
    async updateDefinitions(
      revision: string,
      definitions: AssistantDefinitionInput[],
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
