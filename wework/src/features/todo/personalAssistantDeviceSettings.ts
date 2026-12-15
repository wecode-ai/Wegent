import { ApiError } from '@/api/http'
import {
  assistantNativeModel,
  type PersonalAssistantDefinitionInput,
  type PersonalAssistantDefinition,
  assistantDefinitionInput,
  assistantPortableSettings,
  type PersonalAssistantAccount,
  type PersonalAssistantDefinitionSettings,
} from '@/api/personalAssistantAccount'
import {
  newStandInRole,
  newStandInPrimaryRole,
  type PersonalStandInSettings,
  type StandInIdentity,
  type StandInRole,
} from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  acknowledgeRetirement,
  readRetirements,
  commitLocalStorageValue,
  readCommittedLocalStorageValue,
} from '@/desktop/localStoragePersistence'
import { reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'

export class PersonalAssistantSavePreflightError extends Error {}

export class PersonalAssistantDefinitionSaveError extends Error {
  readonly code: 'cloud_definition_save_unconfirmed' | 'cloud_definition_version_conflict'
  readonly saved: PersonalStandInSettings

  constructor(saved: PersonalStandInSettings, cause: unknown, conflict = false) {
    super('The device settings were saved but the cloud assistant definition was not confirmed', {
      cause,
    })
    this.saved = saved
    this.code = conflict ? 'cloud_definition_version_conflict' : 'cloud_definition_save_unconfirmed'
  }
}

function definitionBackupPrefix(backendUrl: string, userId: number) {
  return `wework.assistant-definition-backups.${JSON.stringify([backendUrl, userId])}.`
}

export function collectPersonalAssistantDefinitionBackups(backendUrl: string, userId: number) {
  const prefix = definitionBackupPrefix(backendUrl, userId)
  const backups: unknown[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (!key?.startsWith(prefix)) continue
    const value = localStorage.getItem(key)
    if (value !== null) backups.push(JSON.parse(value) as unknown)
  }
  return backups
}

async function preserveConflictingDefinitions(
  settings: PersonalStandInSettings,
  account: PersonalAssistantAccount,
  backendUrl: string,
  userId: number,
  isKnownDevice: (id: string) => boolean
) {
  const cloud = definitionInputs(account)
  const primary = cloud.get('@primary')
  const retired = new Set(account.retiredRoleIds)
  const roles = settings.roles
    .filter(role => {
      const definition = cloud.get(role.id)
      return definition
        ? definition.name !== role.name ||
            definition.prompt !== role.prompt ||
            role.executionDeviceId !==
              (definition.executionDeviceId ??
                primary?.executionDeviceId ??
                settings.executionDeviceId) ||
            !isKnownDevice(role.executionDeviceId)
        : retired.has(role.id) || !isKnownDevice(role.executionDeviceId)
    })
    .map(({ id, name, prompt, executionDeviceId }) => ({
      roleId: id,
      name,
      prompt,
      executionDeviceId,
    }))
  if (settings.primary?.prompt && primary && primary.prompt !== settings.primary.prompt)
    roles.unshift({
      roleId: '@primary',
      name: primary.name,
      prompt: settings.primary.prompt,
      executionDeviceId: settings.executionDeviceId,
    })
  if (!roles.length) return
  const key =
    definitionBackupPrefix(backendUrl, userId) +
    JSON.stringify([settings.executionDeviceId, settings.version, account.revision])
  if (await readCommittedLocalStorageValue(key)) return
  await commitLocalStorageValue(
    key,
    JSON.stringify({
      sourceDeviceId: settings.executionDeviceId,
      profileVersion: settings.version,
      cloudRevision: account.revision,
      definitions: roles,
    })
  )
}

export function resolveAssistantExecutionDevice(
  configured: string | undefined,
  primary: string | undefined,
  current: string,
  isKnownDevice: (id: string) => boolean
): string {
  if (configured && isKnownDevice(configured)) return configured
  if (primary && isKnownDevice(primary)) return primary
  return current
}

function applyPortableSettings<T extends StandInIdentity | StandInRole>(
  assistant: T,
  settings: PersonalAssistantDefinitionSettings | undefined,
  {
    primary = false,
    nativeModel,
  }: { primary?: boolean; nativeModel?: StandInIdentity['model'] } = {}
): T {
  if (!settings) return assistant
  return {
    ...assistant,
    enabled: settings.enabled ?? false,
    preferences: settings.preferences ?? (primary ? '' : undefined),
    goalMode: settings.goalMode,
    selfLearningEnabled: settings.selfLearningEnabled,
    channelTaskPolicy: settings.channelTaskPolicy,
    model: settings.model === undefined ? nativeModel : settings.model,
    modelOptions: settings.modelOptions,
    reviewModel: settings.reviewModel,
    selfLearningModel: settings.selfLearningModel,
    ...(assistant.collaboration && {
      collaboration: { ...assistant.collaboration, policy: settings.collaborationPolicy },
    }),
    calendar: settings.calendarPolicy && { policy: settings.calendarPolicy },
  }
}

function applyDefinitionInputs(
  settings: PersonalStandInSettings,
  account: PersonalAssistantAccount,
  definitions: ReturnType<typeof definitionInputs>,
  isKnownDevice: (id: string) => boolean,
  roleDirectory = false,
  bindingDevice?: string
): PersonalStandInSettings {
  const primary = definitions.get('@primary')
  const retired = new Set(account.retiredRoleIds)
  const accountDefinitions = new Map(
    account.definitions.map(definition => [definition.roleId, definition])
  )
  const roles = new Map(
    settings.roles
      .filter(
        role =>
          !retired.has(role.id) &&
          (definitions.has(role.id) || isKnownDevice(role.executionDeviceId))
      )
      .map(role => [
        role.id,
        { ...role, taskPermissions: definitions.get(role.id)?.taskPermissions },
      ])
  )
  for (const [id, definition] of definitions) {
    if (id === '@primary' || (roleDirectory && !roles.has(id))) continue
    const existing = roles.get(id) ?? newStandInRole(settings.executionDeviceId, id)
    const executionDeviceId = resolveAssistantExecutionDevice(
      definition.executionDeviceId,
      primary?.executionDeviceId,
      bindingDevice ?? settings.executionDeviceId,
      isKnownDevice
    )
    const model =
      definition.executionDeviceId === executionDeviceId &&
      existing.model === undefined &&
      !existing.teamRef
        ? accountNativeModel(accountDefinitions.get(id))
        : undefined
    roles.set(
      id,
      applyPortableSettings(
        {
          ...existing,
          executionDeviceId,
          ...(model ? { model } : {}),
          name: definition.name || existing.name,
          prompt: definition.prompt,
          taskPermissions: definition.taskPermissions,
        },
        definition.settings,
        { nativeModel: model }
      )
    )
  }
  const primaryModel =
    primary?.executionDeviceId === settings.executionDeviceId &&
    settings.primary?.model === undefined &&
    !settings.primary?.teamRef
      ? accountNativeModel(accountDefinitions.get('@primary'))
      : undefined
  return {
    ...settings,
    cloudDefinitionRevision: account.revision,
    primary:
      primary &&
      (settings.primary ||
        primary.prompt ||
        primary.taskPermissions ||
        primary.settings ||
        primaryModel)
        ? applyPortableSettings(
            {
              enabled: true,
              preferences: '',
              ...settings.primary,
              prompt: primary.prompt,
              taskPermissions: primary.taskPermissions,
              ...(primaryModel ? { model: primaryModel } : {}),
              ...(primary.settings?.collaborationPolicy &&
                !settings.primary?.collaboration && {
                  collaboration: newStandInPrimaryRole(settings.executionDeviceId).collaboration,
                }),
            },
            primary.settings,
            { primary: true, nativeModel: primaryModel }
          )
        : settings.primary && { ...settings.primary, taskPermissions: undefined },
    roles: [...roles.values()],
  }
}

function applyDefinitions(
  settings: PersonalStandInSettings,
  account: PersonalAssistantAccount,
  isKnownDevice: (id: string) => boolean,
  roleDirectory = false,
  bindingDevice?: string
) {
  return applyDefinitionInputs(
    settings,
    account,
    definitionInputs(account),
    isKnownDevice,
    roleDirectory,
    bindingDevice
  )
}

function projectPortableSettings(
  existing: PersonalAssistantDefinitionSettings | undefined,
  before: StandInIdentity | StandInRole | undefined,
  next: StandInIdentity | StandInRole | undefined,
  pick: 'before' | 'next'
): PersonalAssistantDefinitionSettings | undefined {
  if (!existing || !before || !next) return existing
  const beforePortable = assistantPortableSettings(before)
  const nextPortable = assistantPortableSettings(next)
  if (!beforePortable || !nextPortable) return existing
  const chosen = pick === 'before' ? beforePortable : nextPortable
  const merged: Record<string, unknown> = { ...existing }
  for (const key of [
    'enabled',
    'preferences',
    'goalMode',
    'channelTaskPolicy',
    'collaborationPolicy',
    'calendarPolicy',
  ] as const) {
    if (!dequal(beforePortable[key], nextPortable[key])) {
      if (chosen[key] === undefined) delete merged[key]
      else merged[key] = chosen[key]
    }
  }
  return merged as PersonalAssistantDefinitionSettings
}

function projectProposalDefinitionMap(
  account: PersonalAssistantAccount,
  before: PersonalStandInSettings,
  next: PersonalStandInSettings,
  pick: 'before' | 'next'
) {
  const definitions = definitionInputs(account)
  const primary = definitions.get('@primary')
  const accountDefinitions = new Map(account.definitions.map(row => [row.roleId, row]))
  if (primary && next.primary) {
    const selected = pick === 'before' ? before : next
    const identity = selected.primary
    if (before.primary?.prompt !== next.primary.prompt) {
      primary.prompt = identity?.prompt ?? ''
    }
    primary.settings = projectPortableSettings(primary.settings, before.primary, next.primary, pick)
    if (
      identity &&
      primary.executionDeviceId === selected.executionDeviceId &&
      !dequal(before.primary?.model, next.primary.model)
    ) {
      updateNativeModel(primary, identity, accountDefinitions.get('@primary'))
    }
  }
  const previous = new Map(before.roles.map(role => [role.id, role]))
  const retired = new Set(account.retiredRoleIds)
  for (const role of next.roles) {
    const old = previous.get(role.id)
    previous.delete(role.id)
    const existing = definitions.get(role.id)
    if (!old) {
      if (pick === 'before') {
        definitions.delete(role.id)
        continue
      }
      if (existing || retired.has(role.id)) continue
      const input: PersonalAssistantDefinitionInput = {
        roleId: role.id,
        name: role.name,
        prompt: role.prompt,
        executionDeviceId: role.executionDeviceId,
        taskPermissions: undefined,
        settings: undefined,
      }
      updateNativeModel(input, role, accountDefinitions.get(role.id))
      definitions.set(role.id, input)
      continue
    }
    if (!existing || retired.has(role.id)) continue
    const selected = pick === 'before' ? old : role
    const nameChanged = old.name !== role.name
    const promptChanged = old.prompt !== role.prompt
    const deviceChanged = old.executionDeviceId !== role.executionDeviceId
    const modelChanged = !dequal(old.model, role.model)
    const nextSettings = projectPortableSettings(existing.settings, old, role, pick)
    const settingsChanged = !dequal(nextSettings, existing.settings)
    if (!nameChanged && !promptChanged && !deviceChanged && !modelChanged && !settingsChanged)
      continue
    const input: PersonalAssistantDefinitionInput = {
      roleId: role.id,
      name: nameChanged ? selected.name : existing.name,
      prompt: promptChanged ? selected.prompt : existing.prompt,
      executionDeviceId: deviceChanged
        ? selected.executionDeviceId
        : (existing.executionDeviceId ?? selected.executionDeviceId),
      taskPermissions: existing.taskPermissions,
      settings: nextSettings,
    }
    if (modelChanged && input.executionDeviceId === selected.executionDeviceId) {
      updateNativeModel(input, selected, accountDefinitions.get(role.id))
    }
    definitions.set(role.id, input)
  }
  if (pick === 'next') {
    for (const id of previous.keys()) definitions.delete(id)
  }
  return definitions
}

function projectProposalDefinitions(
  account: PersonalAssistantAccount,
  before: PersonalStandInSettings,
  next: PersonalStandInSettings
) {
  return projectProposalDefinitionMap(account, before, next, 'next')
}

function projectProposalBaseDefinitions(
  account: PersonalAssistantAccount,
  before: PersonalStandInSettings,
  next: PersonalStandInSettings
) {
  return projectProposalDefinitionMap(account, before, next, 'before')
}

function definitionInputs(account: PersonalAssistantAccount) {
  return new Map<string, PersonalAssistantDefinitionInput>(
    account.definitions.map(definition => [
      definition.roleId,
      {
        ...assistantDefinitionInput(definition),
        taskPermissions: definition.taskPermissions,
        settings: definition.settings,
      },
    ])
  )
}

function cloudDefinitionUpdates(
  definitions: ReturnType<typeof definitionInputs>,
  permissionRoleId?: string,
  settingsRoleId?: string
) {
  return [...definitions.values()].map(({ taskPermissions, settings, ...definition }) => ({
    ...definition,
    ...(definition.roleId === permissionRoleId && taskPermissions && { taskPermissions }),
    ...(definition.roleId === settingsRoleId && settings && { settings }),
  }))
}

function accountNativeModel(definition: PersonalAssistantDefinition | undefined) {
  const policy = definition?.bot.spec?.model_policy
  return policy?.mode === 'fixed' ? assistantNativeModel(policy.model) : undefined
}

function updateNativeModel(
  input: PersonalAssistantDefinitionInput,
  identity: Pick<StandInIdentity, 'model' | 'teamRef'>,
  previous: PersonalAssistantDefinition | undefined
) {
  if (identity.teamRef) return
  const existing = accountNativeModel(previous)
  const previousDevice = previous?.bot.spec?.execution_policy?.environment_id
  if (!input.executionDeviceId) return
  const model = assistantNativeModel(identity.model)
  if (model && (previousDevice !== input.executionDeviceId || !dequal(model, existing))) {
    input.model = model
  } else if (
    previousDevice === input.executionDeviceId &&
    existing &&
    identity.model !== undefined &&
    !model
  ) {
    input.model = null
  }
}

function matchesNativeModels(
  account: PersonalAssistantAccount,
  wanted: ReturnType<typeof definitionInputs>
) {
  const definitions = new Map(
    account.definitions.map(definition => [definition.roleId, definition])
  )
  for (const { roleId, model } of wanted.values()) {
    if (
      model !== undefined &&
      !dequal(accountNativeModel(definitions.get(roleId)), model ?? undefined)
    ) {
      return false
    }
  }
  return true
}

function matchesDefinitions(
  account: PersonalAssistantAccount,
  wanted: ReturnType<typeof definitionInputs>
) {
  const current = definitionInputs(account)
  return (
    wanted.size === current.size &&
    matchesNativeModels(account, wanted) &&
    [...wanted.values()].every(
      ({ roleId, name, prompt, executionDeviceId, taskPermissions, settings }) => {
        const definition = current.get(roleId)
        return (
          definition?.name === name &&
          definition.prompt === prompt &&
          definition.executionDeviceId === executionDeviceId &&
          dequal(definition.taskPermissions, taskPermissions) &&
          dequal(definition.settings, settings)
        )
      }
    )
  )
}

function updateDefinitionInputs(
  account: PersonalAssistantAccount,
  settings: PersonalStandInSettings,
  saved: PersonalStandInSettings | undefined,
  change: Parameters<StandInExecutorApi['personalSave']>[4]
) {
  const definitions = definitionInputs(account)
  if (!change || change.roleId === '@primary') {
    const primary = definitions.get('@primary')
    if (primary && settings.primary) {
      primary.prompt = settings.primary.prompt
      const identity = saved?.primary
      if (
        saved &&
        identity &&
        (primary.executionDeviceId === saved.executionDeviceId ||
          (!primary.executionDeviceId && !identity.teamRef && assistantNativeModel(identity.model)))
      ) {
        primary.executionDeviceId = saved.executionDeviceId
        updateNativeModel(
          primary,
          identity,
          account.definitions.find(row => row.roleId === '@primary')
        )
      }
      if (change?.permissionEdit) {
        primary.taskPermissions = settings.primary.taskPermissions ?? {
          permissionMode: 'read-only',
        }
      }
      if (change?.settingsChanged)
        primary.settings = assistantPortableSettings(
          saved && identity && primary.executionDeviceId === saved.executionDeviceId
            ? { ...settings.primary, model: identity.model }
            : settings.primary
        )
    }
  } else if (change.kind === 'delete') {
    definitions.delete(change.roleId)
  } else {
    const role = settings.roles.find(role => role.id === change.roleId)
    const definition = definitions.get(change.roleId)
    if (change.executionDeviceOnly && definition && role) {
      definition.executionDeviceId = role.executionDeviceId
      return definitions
    }
    if (
      role &&
      (definition ||
        ((change.kind === 'create' || change.permissionEdit) &&
          !account.retiredRoleIds.includes(role.id)))
    ) {
      const input: PersonalAssistantDefinitionInput = {
        roleId: role.id,
        name: role.name,
        prompt: role.prompt,
        executionDeviceId: role.executionDeviceId,
        taskPermissions: change.permissionEdit
          ? (role.taskPermissions ?? { permissionMode: 'read-only' })
          : change.kind === 'create'
            ? role.taskPermissions
            : definition?.taskPermissions,
        settings:
          change.settingsChanged || change.kind === 'create'
            ? assistantPortableSettings(role)
            : definition?.settings,
      }
      const identity = saved?.roles.find(row => row.id === role.id)
      if (
        saved &&
        !change.permissionEdit?.only &&
        identity?.executionDeviceId === saved.executionDeviceId &&
        input.executionDeviceId === saved.executionDeviceId
      ) {
        if (change.settingsChanged || change.kind === 'create')
          input.settings = assistantPortableSettings({ ...role, model: identity.model })
        updateNativeModel(
          input,
          identity,
          account.definitions.find(row => row.roleId === role.id)
        )
      }
      definitions.set(role.id, input)
    }
  }
  return definitions
}

export function personalAssistantDeviceSettings(
  services: WorkbenchServices,
  readAccount: () => PersonalAssistantAccount | undefined,
  publish: (account: PersonalAssistantAccount) => void,
  backendUrl = '',
  isKnownDevice: (id: string) => boolean = () => true,
  bindingDevice?: string
): WorkbenchServices {
  const executor = services.standInApi
  const cloud = services.personalAssistantAccountApi
  if (!executor || !cloud) return services
  let unresolvedDefinitionRevision: string | undefined
  const syncDefinitions = async (
    account: PersonalAssistantAccount,
    saved: PersonalStandInSettings,
    definitions: ReturnType<typeof definitionInputs>,
    retireRoleId?: string,
    editedPermissionRoleId?: string,
    editedSettingsRoleId?: string
  ) => {
    const matches = (candidate: PersonalAssistantAccount) =>
      matchesDefinitions(candidate, definitions) &&
      (!retireRoleId || candidate.retiredRoleIds.includes(retireRoleId))
    if (matches(account))
      return applyDefinitions(saved, account, isKnownDevice, false, bindingDevice)
    try {
      const updated = await cloud.updateDefinitions(
        account.revision,
        cloudDefinitionUpdates(definitions, editedPermissionRoleId, editedSettingsRoleId),
        ...(retireRoleId ? ([retireRoleId] as const) : [])
      )
      if (retireRoleId && !updated.retiredRoleIds.includes(retireRoleId))
        throw new Error('Cloud assistant retirement was not confirmed')
      if (!matchesNativeModels(updated, definitions)) {
        throw new Error('Cloud assistant response did not confirm the selected execution model')
      }
      if (
        editedPermissionRoleId &&
        !dequal(
          updated.definitions.find(role => role.roleId === editedPermissionRoleId)?.taskPermissions,
          definitions.get(editedPermissionRoleId)?.taskPermissions
        )
      ) {
        throw new Error('Cloud assistant task permissions were not confirmed')
      }
      if (
        editedSettingsRoleId &&
        !dequal(
          updated.definitions.find(role => role.roleId === editedSettingsRoleId)?.settings,
          definitions.get(editedSettingsRoleId)?.settings
        )
      ) {
        throw new Error('Cloud assistant settings were not confirmed')
      }
      publish(updated)
      return applyDefinitions(saved, updated, isKnownDevice, false, bindingDevice)
    } catch (cause) {
      const latest = await cloud.get().catch(() => null)
      const conflict =
        (cause instanceof ApiError && cause.status === 409) ||
        Boolean(latest && latest.revision !== account.revision)
      if (latest) {
        publish(latest)
        if (matches(latest))
          return applyDefinitions(saved, latest, isKnownDevice, false, bindingDevice)
      }
      if (conflict && (!latest || latest.revision === account.revision)) {
        unresolvedDefinitionRevision = account.revision
      }
      throw new PersonalAssistantDefinitionSaveError(
        applyDefinitions(saved, latest ?? account, isKnownDevice, false, bindingDevice),
        cause,
        conflict
      )
    }
  }
  const retirementPrefix = (userId: number, deviceId: string) =>
    `wework.assistant-retirement.${JSON.stringify([backendUrl, userId, deviceId])}.`
  const parseRetirementIntent = (raw: string) => {
    const parsed: unknown = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('version' in parsed) ||
      typeof parsed.version !== 'number' ||
      !('cloudRevision' in parsed) ||
      typeof parsed.cloudRevision !== 'string' ||
      !('hadCloudDefinition' in parsed) ||
      typeof parsed.hadCloudDefinition !== 'boolean'
    ) {
      return null
    }
    return parsed as {
      version: number
      cloudRevision: string
      hadCloudDefinition: boolean
    }
  }
  const recoverRetirements = async (
    settings: PersonalStandInSettings,
    account: PersonalAssistantAccount,
    prefix: string,
    deviceId: string
  ) => {
    let entries: Record<string, string>
    try {
      entries = await readRetirements(prefix)
    } catch (cause) {
      reportStandInError('recover-assistant-retirement', cause, deviceId)
      return readAccount() ?? account
    }
    account = readAccount() ?? account
    for (const [key, raw] of Object.entries(entries)) {
      const roleId = key.slice(prefix.length)
      if (!account.retiredRoleIds.includes(roleId)) {
        if (settings.roles.some(role => role.id === roleId)) continue
        let intent: ReturnType<typeof parseRetirementIntent>
        try {
          intent = parseRetirementIntent(raw)
        } catch (cause) {
          reportStandInError('recover-assistant-retirement', cause, deviceId)
          await acknowledgeRetirement(key, raw).catch(() => {})
          continue
        }
        if (!intent) {
          await acknowledgeRetirement(key, raw).catch(() => {})
          continue
        }
        const definitions = definitionInputs(account)
        // A concurrent edit to this role requires a fresh deletion confirmation.
        if (
          settings.version <= intent.version ||
          (account.revision !== intent.cloudRevision &&
            (intent.hadCloudDefinition || definitions.has(roleId)))
        )
          continue
        definitions.delete(roleId)
        try {
          await syncDefinitions(account, settings, definitions, roleId)
          account = readAccount() ?? account
        } catch (cause) {
          reportStandInError('recover-assistant-retirement', cause, deviceId)
          account = readAccount() ?? account
          // Stop further cloud mutations so a later role cannot advance the revision
          // and invalidate this pending intent before the next retry.
          break
        }
      }
      if (account.retiredRoleIds.includes(roleId)) {
        await acknowledgeRetirement(key, raw).catch(cause =>
          reportStandInError('recover-assistant-retirement', cause, deviceId)
        )
      }
    }
    return readAccount() ?? account
  }
  return {
    ...services,
    standInApi: {
      ...executor,
      async proposal(userId, deviceId, roleId) {
        const proposal = await executor.proposal(userId, deviceId, roleId)
        const account = readAccount()
        if (!proposal || !account) return proposal
        const rawBefore =
          proposal.baseSettings ??
          proposal.transferRecovery?.originalBefore ??
          (await executor.personalGet(userId, deviceId))
        const definitions = projectProposalDefinitions(account, rawBefore, proposal.settings)
        const baseDefinitions = projectProposalBaseDefinitions(
          account,
          rawBefore,
          proposal.settings
        )
        return {
          ...proposal,
          baseSettings: applyDefinitionInputs(
            rawBefore,
            account,
            baseDefinitions,
            isKnownDevice,
            false,
            bindingDevice
          ),
          settings: applyDefinitionInputs(
            proposal.settings,
            account,
            definitions,
            isKnownDevice,
            false,
            bindingDevice
          ),
        }
      },
      async resolveProposal(userId, deviceId, proposalId, accept, undoVersion, options) {
        const account = readAccount()
        if (!accept || !account)
          return executor.resolveProposal(
            userId,
            deviceId,
            proposalId,
            accept,
            undoVersion,
            options
          )
        if (options?.skipSettingsSave) {
          const saved = await executor.resolveProposal(
            userId,
            deviceId,
            proposalId,
            accept,
            undoVersion,
            options
          )
          return applyDefinitions(
            saved,
            readAccount() ?? account,
            isKnownDevice,
            false,
            bindingDevice
          )
        }
        const before = await executor.personalGet(userId, deviceId)
        const saved = await executor.resolveProposal(
          userId,
          deviceId,
          proposalId,
          accept,
          undoVersion,
          options
        )
        return syncDefinitions(account, saved, projectProposalDefinitions(account, before, saved))
      },
      async personalGet(userId, deviceId, options) {
        const settings = await executor.personalGet(userId, deviceId, options)
        let account = readAccount()
        const unresolved = unresolvedDefinitionRevision
        if (unresolved !== undefined && !options?.deviceSettingsOnly) {
          if (account?.revision === unresolved) {
            const latest = await cloud.get()
            if (!latest) throw new Error('Cloud assistant definition is unavailable')
            const current = readAccount()
            if (current?.revision !== account.revision) account = current
            else {
              publish(latest)
              account = latest
            }
          }
          if (unresolvedDefinitionRevision === unresolved && account?.revision !== unresolved) {
            unresolvedDefinitionRevision = undefined
          }
        }
        if (!account) return settings
        if (!options?.deviceSettingsOnly && !options?.roleDirectory)
          account = await recoverRetirements(
            settings,
            account,
            retirementPrefix(userId, deviceId),
            deviceId
          )
        await preserveConflictingDefinitions(
          settings,
          account,
          backendUrl,
          userId,
          isKnownDevice
        ).catch(cause => reportStandInError('backup-assistant-definition', cause, deviceId))
        return options?.deviceSettingsOnly
          ? { ...settings, cloudDefinitionRevision: account.revision }
          : applyDefinitions(
              settings,
              account,
              isKnownDevice,
              options?.roleDirectory,
              bindingDevice
            )
      },
      async personalSave(
        userId,
        settings,
        deviceId,
        transferRoleId,
        definitionChange,
        portableTeam
      ) {
        const { cloudDefinitionRevision, ...deviceSettings } = settings
        const account = readAccount()
        if (!account) {
          if (definitionChange?.cloudOnly) return settings
          return executor.personalSave(
            userId,
            deviceSettings,
            deviceId,
            transferRoleId,
            definitionChange,
            portableTeam
          )
        }
        if (transferRoleId && !definitionChange) {
          return executor.personalSave(
            userId,
            deviceSettings,
            deviceId,
            transferRoleId,
            definitionChange,
            portableTeam
          )
        }
        if (
          cloudDefinitionRevision !== account.revision ||
          unresolvedDefinitionRevision === account.revision
        ) {
          throw Object.assign(
            new PersonalAssistantSavePreflightError('Cloud assistant definition changed'),
            {
              code: 'cloud_definition_version_conflict',
            }
          )
        }
        if (definitionChange?.cloudOnly) {
          const nextDefinitions = updateDefinitionInputs(
            account,
            settings,
            undefined,
            definitionChange
          )
          const model = definitionChange.recoveredModel
          if (model) {
            const definition = nextDefinitions.get(definitionChange.roleId)
            const current = accountNativeModel(
              account.definitions.find(row => row.roleId === definitionChange.roleId)
            )
            if (
              !definition ||
              (definition.executionDeviceId &&
                definition.executionDeviceId !== settings.executionDeviceId) ||
              (!dequal(current, model.before) && !dequal(current, model.after))
            ) {
              throw Object.assign(
                new PersonalAssistantSavePreflightError('Cloud assistant model changed'),
                {
                  code: 'version_conflict',
                }
              )
            }
            if (!dequal(current, model.after)) {
              definition.executionDeviceId = settings.executionDeviceId
              definition.model = model.after ?? null
            }
          }
          if (definitionChange.kind === 'create') {
            if (
              account.retiredRoleIds.includes(definitionChange.roleId) ||
              (account.definitions.some(role => role.roleId === definitionChange.roleId) &&
                !matchesDefinitions(account, nextDefinitions))
            ) {
              throw Object.assign(
                new PersonalAssistantSavePreflightError('Cloud assistant definition changed'),
                { code: 'version_conflict' }
              )
            }
          }
          return syncDefinitions(
            account,
            deviceSettings,
            nextDefinitions,
            definitionChange.kind === 'delete' ? definitionChange.roleId : undefined,
            !definitionChange.executionDeviceOnly && definitionChange.kind === 'create'
              ? definitionChange.roleId
              : undefined,
            !definitionChange.executionDeviceOnly &&
              (definitionChange.settingsChanged || definitionChange.kind === 'create')
              ? definitionChange.roleId
              : undefined
          )
        }
        let promotedRoleId: string | undefined
        if (definitionChange?.permissionEdit) {
          const { roleId, permissionEdit } = definitionChange
          const baseline = account.definitions.find(role => role.roleId === roleId)
          if (
            permissionEdit.revision !== account.revision ||
            !dequal(baseline?.taskPermissions, permissionEdit.before) ||
            account.retiredRoleIds.includes(roleId)
          ) {
            throw Object.assign(
              new PersonalAssistantSavePreflightError('Assistant permissions changed'),
              { code: 'version_conflict' }
            )
          }
          if (baseline && permissionEdit.only) {
            const definitions = definitionInputs(account)
            const definition = definitions.get(roleId)!
            const edited =
              roleId === '@primary'
                ? settings.primary
                : settings.roles.find(role => role.id === roleId)
            definition.taskPermissions = edited?.taskPermissions ?? { permissionMode: 'read-only' }
            return syncDefinitions(account, settings, definitions, undefined, roleId)
          }
          if (!baseline) promotedRoleId = roleId
        }
        const device = await executor.personalGet(userId, deviceId).catch(cause => {
          throw new PersonalAssistantSavePreflightError('Unable to read the target assistant', {
            cause,
          })
        })
        if (promotedRoleId && definitionChange) {
          const verified = device.roles.find(role => role.id === promotedRoleId)
          if (
            !verified ||
            device.userId !== userId ||
            (verified.executionDeviceId !== deviceId &&
              verified.executionDeviceId !== device.executionDeviceId)
          ) {
            throw Object.assign(
              new PersonalAssistantSavePreflightError('Unable to verify the device assistant'),
              {
                code: 'version_conflict',
              }
            )
          }
          if (definitionChange.permissionEdit?.only) {
            const requested = settings.roles.find(role => role.id === promotedRoleId)
            const definitions = updateDefinitionInputs(
              account,
              {
                ...device,
                roles: [{ ...verified, taskPermissions: requested?.taskPermissions }],
              },
              device,
              { ...definitionChange, settingsChanged: false }
            )
            return syncDefinitions(account, device, definitions, undefined, promotedRoleId)
          }
        }
        await preserveConflictingDefinitions(device, account, backendUrl, userId, isKnownDevice)
        const configured = new Map(device.roles.map(role => [role.id, role]))
        const retired = new Set(account.retiredRoleIds)
        const projectedSettings = applyDefinitions(
          device,
          account,
          isKnownDevice,
          false,
          bindingDevice
        )
        const projected = new Map(projectedSettings.roles.map(role => [role.id, role]))
        const localRoles = settings.roles
          .filter(role => {
            if (retired.has(role.id)) return false
            const original = projected.get(role.id)
            return (
              configured.has(role.id) ||
              !original ||
              (definitionChange?.roleId === role.id &&
                definitionChange.kind !== 'delete' &&
                role.executionDeviceId === deviceId) ||
              !dequal(role, { ...original, prompt: role.prompt, name: role.name })
            )
          })
          .map(role => ({ ...role, taskPermissions: configured.get(role.id)?.taskPermissions }))
        const hiddenRoles = device.roles
          .filter(role => !projected.has(role.id))
          .filter(role => role.id !== definitionChange?.roleId)
        const primary =
          (definitionChange && definitionChange.roleId !== '@primary') ||
          (!device.primary && dequal(settings.primary, projectedSettings.primary))
            ? device.primary
            : deviceSettings.primary && {
                ...deviceSettings.primary,
                taskPermissions: device.primary?.taskPermissions,
              }
        const retirementKey =
          definitionChange?.kind === 'delete' &&
          configured.has(definitionChange.roleId) &&
          settings.version === device.version
            ? retirementPrefix(userId, deviceId) + definitionChange.roleId
            : undefined
        const retirementIntent =
          retirementKey && definitionChange
            ? JSON.stringify({
                requestId: crypto.randomUUID(),
                version: device.version,
                cloudRevision: account.revision,
                hadCloudDefinition: account.definitions.some(
                  role => role.roleId === definitionChange.roleId
                ),
              })
            : undefined
        if (retirementKey && retirementIntent)
          await commitLocalStorageValue(retirementKey, retirementIntent)
        // Apply permission edits only through the cloud CAS.
        const saved = await executor.personalSave(
          userId,
          {
            ...deviceSettings,
            primary,
            roles: [...localRoles, ...hiddenRoles],
          },
          deviceId,
          transferRoleId,
          definitionChange,
          portableTeam
        )
        const result = await syncDefinitions(
          account,
          saved,
          updateDefinitionInputs(account, settings, saved, definitionChange),
          definitionChange?.kind === 'delete' ? definitionChange.roleId : undefined,
          !definitionChange?.executionDeviceOnly &&
            (definitionChange?.permissionEdit || definitionChange?.kind === 'create')
            ? definitionChange.roleId
            : undefined,
          !definitionChange?.executionDeviceOnly &&
            (definitionChange?.settingsChanged || definitionChange?.kind === 'create')
            ? definitionChange.roleId
            : undefined
        )
        if (retirementKey && retirementIntent)
          await acknowledgeRetirement(retirementKey, retirementIntent)
        return result
      },
    },
  }
}
