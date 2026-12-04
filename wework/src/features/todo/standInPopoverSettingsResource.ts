import { LOCAL_USER } from '@/api/local/localSession'
import {
  assistantDefinitionName,
  subscribePersonalAssistantAccount,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import {
  disconnectStandInProject,
  newStandInPrimaryRole,
  newStandInRole,
  roleIncludesProject,
  subscribePersonalStandIn,
  type PersonalStandInSettings,
  type StandInProjectRef,
  type StandInRole,
} from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { reportStandInError } from '@/lib/stand-in-error-message'
import { findWorkbenchDevice, getWorkbenchDeviceIds } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { resolveAssistantExecutionDevice } from './personalAssistantDeviceSettings'
import {
  configuredPrimaryStandInDevice,
  resolveReachableStandInDevice,
} from './standInAccountInstanceSource'
import { availableStandInDevices } from './standInDevices'
import { getStandInAccountStopIntent } from './standInLocalInstanceSource'
import { projectRefKey, updateProjectSource, type ProjectSource } from './standInProjects'

export interface ProjectStandInAssistant {
  id: string
  isPrimary: boolean
  deviceId: string
  name: string
  prompt: string
  enabledForProject: boolean
  reachable: boolean
  stopped: boolean
  localProjectUnavailable: boolean
}

export interface ProjectStandInSnapshot {
  localDeviceId: string
  primaryDeviceId: string
  assistants: ProjectStandInAssistant[]
  account: PersonalAssistantAccount | null
  profilesByDevice: ReadonlyMap<string, PersonalStandInSettings>
  failedDevices?: ReadonlySet<string>
  loadError?: unknown
}

export function canonicalizeProjectStandInDevice(
  candidate: string | undefined,
  localDeviceId: string,
  devices: DeviceInfo[]
): string | undefined {
  return resolveReachableStandInDevice(candidate, localDeviceId, devices)
}

function connectProjectCollaboration(
  source: ProjectSource,
  projectRef: StandInProjectRef
): ProjectSource {
  return updateProjectSource(source, {
    allProjects: source.enabled && source.allProjects,
    projects: source.projects.some(item => projectRefKey(item) === projectRefKey(projectRef))
      ? source.projects
      : [...source.projects, projectRef],
    excludedProjects: source.excludedProjects.filter(
      item => projectRefKey(item) !== projectRefKey(projectRef)
    ),
  })
}

function disconnectProjectCollaboration(
  source: ProjectSource,
  projectRef: StandInProjectRef
): ProjectSource {
  const disconnected = disconnectStandInProject(
    { collaboration: source } as StandInRole,
    projectRef
  ).collaboration
  return updateProjectSource(disconnected, {})
}

export function applyProjectToggleToSettings(
  settings: PersonalStandInSettings,
  assistant: Pick<ProjectStandInAssistant, 'id' | 'isPrimary' | 'deviceId' | 'name' | 'prompt'>,
  projectRef: StandInProjectRef,
  enabled: boolean
): PersonalStandInSettings {
  if (assistant.isPrimary) {
    const existing = settings.primary ?? {
      enabled: true,
      prompt: assistant.prompt,
      preferences: '',
    }
    const baseCollaboration =
      existing.collaboration ?? newStandInPrimaryRole(settings.executionDeviceId).collaboration
    const collaboration = enabled
      ? connectProjectCollaboration(baseCollaboration, projectRef)
      : disconnectProjectCollaboration(baseCollaboration, projectRef)
    return {
      ...settings,
      primary: {
        ...existing,
        enabled: enabled ? true : existing.enabled,
        collaboration,
      },
    }
  }
  const existingRole = settings.roles.find(role => role.id === assistant.id)
  if (!existingRole) {
    if (!enabled) return settings
    const created = newStandInRole(settings.executionDeviceId, assistant.id)
    return {
      ...settings,
      roles: [
        ...settings.roles,
        {
          ...created,
          name: assistant.name,
          prompt: assistant.prompt,
          enabled: true,
          collaboration: updateProjectSource(created.collaboration, {
            allProjects: false,
            projects: [projectRef],
            excludedProjects: [],
          }),
        },
      ],
    }
  }
  return {
    ...settings,
    roles: settings.roles.map(role => {
      if (role.id !== assistant.id) return role
      return enabled
        ? {
            ...role,
            enabled: true,
            collaboration: connectProjectCollaboration(role.collaboration, projectRef),
          }
        : {
            ...role,
            collaboration: disconnectProjectCollaboration(role.collaboration, projectRef),
          }
    }),
  }
}

export function buildProjectStandInAssistants({
  projectRef,
  localDeviceId,
  primaryDeviceId,
  account,
  profilesByDevice,
  failedDevices,
  devices,
  userId,
}: {
  projectRef: StandInProjectRef
  localDeviceId: string
  primaryDeviceId: string
  account: PersonalAssistantAccount | null
  profilesByDevice: ReadonlyMap<string, PersonalStandInSettings>
  failedDevices?: ReadonlySet<string>
  devices: DeviceInfo[]
  userId: number
}): ProjectStandInAssistant[] {
  const canonicalPrimaryDevice =
    canonicalizeProjectStandInDevice(primaryDeviceId, localDeviceId, devices) ?? primaryDeviceId
  const canonicalProfiles = new Map<string, PersonalStandInSettings>()
  for (const [deviceKey, profile] of profilesByDevice) {
    const canonical =
      canonicalizeProjectStandInDevice(deviceKey, localDeviceId, devices) ?? deviceKey
    if (!canonicalProfiles.has(canonical) || canonical === deviceKey) {
      canonicalProfiles.set(canonical, profile)
    }
  }

  const knownDevices = new Set(
    [
      canonicalPrimaryDevice,
      localDeviceId,
      ...devices.flatMap(getWorkbenchDeviceIds),
      ...canonicalProfiles.keys(),
      ...(failedDevices ?? []),
    ].filter(Boolean)
  )
  const isKnownDevice = (id: string) => knownDevices.has(id)
  const canonicalConfiguredPrimary = canonicalizeProjectStandInDevice(
    configuredPrimaryStandInDevice(account ?? undefined),
    localDeviceId,
    devices
  )
  const assistants: ProjectStandInAssistant[] = []

  const isDeviceStopped = (device: string, profile: PersonalStandInSettings | undefined) =>
    Boolean(
      profile?.lifecycle?.status ||
      (account && getStandInAccountStopIntent(account, device, devices))
    )

  if (canonicalPrimaryDevice) {
    const primaryProfile = canonicalProfiles.get(canonicalPrimaryDevice)
    const stopped = isDeviceStopped(canonicalPrimaryDevice, primaryProfile)
    const reachable = Boolean(primaryProfile) && !stopped
    const localProjectUnavailable =
      projectRef.store === 'local' && canonicalPrimaryDevice !== localDeviceId
    const primaryIdentity = primaryProfile?.primary
    const primaryDefinition = account?.definitions.find(entry => entry.roleId === '@primary')
    assistants.push({
      id: '@primary',
      isPrimary: true,
      deviceId: canonicalPrimaryDevice,
      name: '',
      prompt: primaryDefinition?.ghost.spec.systemPrompt ?? primaryIdentity?.prompt ?? '',
      enabledForProject: Boolean(
        reachable &&
        !localProjectUnavailable &&
        primaryIdentity?.enabled &&
        primaryIdentity.collaboration &&
        roleIncludesProject({ collaboration: primaryIdentity.collaboration }, projectRef)
      ),
      reachable,
      stopped,
      localProjectUnavailable,
    })
  }

  const retired = new Set(account?.retiredRoleIds ?? [])
  const seenKeys = new Set<string>()
  const seenDeviceRoles = new Set<string>()

  for (const definition of account?.definitions ?? []) {
    if (definition.roleId === '@primary' || retired.has(definition.roleId)) continue
    const canonicalConfigured = canonicalizeProjectStandInDevice(
      definition.bot.spec?.execution_policy?.environment_id,
      localDeviceId,
      devices
    )
    const targetDevice = resolveAssistantExecutionDevice(
      canonicalConfigured,
      canonicalConfiguredPrimary,
      canonicalPrimaryDevice,
      isKnownDevice
    )
    if (!targetDevice) continue
    const profile = canonicalProfiles.get(targetDevice)
    const role = profile?.roles.find(item => item.id === definition.roleId)
    const stopped = isDeviceStopped(targetDevice, profile)
    const reachable = Boolean(profile) && !stopped
    const localProjectUnavailable = projectRef.store === 'local' && targetDevice !== localDeviceId
    const key = role?.migrationSource ?? JSON.stringify([targetDevice, userId, definition.roleId])
    seenKeys.add(key)
    seenDeviceRoles.add(`${targetDevice}:${definition.roleId}`)
    assistants.push({
      id: definition.roleId,
      isPrimary: false,
      deviceId: targetDevice,
      name: assistantDefinitionName(definition) ?? role?.name ?? '',
      prompt: definition.ghost.spec.systemPrompt,
      enabledForProject: Boolean(
        reachable &&
        !localProjectUnavailable &&
        role?.enabled &&
        roleIncludesProject(role, projectRef)
      ),
      reachable,
      stopped,
      localProjectUnavailable,
    })
  }

  const orderedDevices = [
    ...new Set([canonicalPrimaryDevice, localDeviceId, ...[...canonicalProfiles.keys()].sort()]),
  ].filter(Boolean)

  for (const device of orderedDevices) {
    const profile = canonicalProfiles.get(device)
    if (!profile) continue
    for (const role of profile.roles) {
      if (retired.has(role.id)) continue
      if (device !== canonicalPrimaryDevice && !role.name && !role.prompt && !role.enabled) continue
      const rawOwner = role.executionDeviceId?.trim()
      const ownerDevice = rawOwner
        ? (canonicalizeProjectStandInDevice(rawOwner, localDeviceId, devices) ?? rawOwner)
        : device
      if (ownerDevice !== device && canonicalProfiles.has(ownerDevice)) continue
      const key = role.migrationSource ?? JSON.stringify([ownerDevice, userId, role.id])
      const deviceRoleKey = `${ownerDevice}:${role.id}`
      if (seenKeys.has(key) || seenDeviceRoles.has(deviceRoleKey)) continue
      seenKeys.add(key)
      seenDeviceRoles.add(deviceRoleKey)
      // Never inherit reachability or enabled state from a redirecting source device.
      const ownerProfile = canonicalProfiles.get(ownerDevice)
      const ownerRole = ownerProfile?.roles.find(item => item.id === role.id)
      const ownerStopped = isDeviceStopped(ownerDevice, ownerProfile)
      const reachable = Boolean(ownerProfile) && !ownerStopped
      const localProjectUnavailable = projectRef.store === 'local' && ownerDevice !== localDeviceId
      assistants.push({
        id: role.id,
        isPrimary: false,
        deviceId: ownerDevice,
        name: ownerRole?.name || role.name,
        prompt: ownerRole?.prompt ?? role.prompt,
        enabledForProject: Boolean(
          reachable &&
          !localProjectUnavailable &&
          ownerRole?.enabled &&
          roleIncludesProject(ownerRole, projectRef)
        ),
        reachable,
        stopped: ownerStopped,
        localProjectUnavailable,
      })
    }
  }

  return assistants
}

/** Load and subscribe to all account assistants across reachable devices for one project. */
export function createStandInPopoverSettingsResource({
  services,
  userId,
  projectRef,
  devices,
  deviceId,
}: {
  services: WorkbenchServices
  userId: number
  projectRef: StandInProjectRef
  devices: DeviceInfo[]
  deviceId?: string
}) {
  const api = services.standInApi!
  const identify = services.getLocalRuntimeSidebarIdentity
  const accountApi = userId !== LOCAL_USER.id ? services.personalAssistantAccountApi : undefined
  const deviceKey = devices
    .map(
      item => `${getWorkbenchDeviceIds(item).join(',')}:${item.device_type ?? ''}:${item.status}`
    )
    .sort()
    .join('\n')
  const pendingLiveUpdates: PersonalStandInSettings[] = []
  let publishedAccount: PersonalAssistantAccount | undefined

  const resource = createAsyncResource<ProjectStandInSnapshot | null>(
    JSON.stringify([
      'stand-in-project-assistants',
      userId,
      projectRef.store,
      projectRef.id,
      deviceId ?? '',
      deviceKey,
    ]),
    async signal => {
      const acceptedAccount = publishedAccount
      publishedAccount = undefined
      let firstError: unknown
      const failedDevices = new Set<string>()
      const [identity, account] = await Promise.all([
        identify?.() ?? Promise.resolve(null),
        acceptedAccount
          ? Promise.resolve(acceptedAccount)
          : accountApi
            ? accountApi.get(signal).catch(cause => {
                if (signal.aborted) throw cause
                if (!firstError) firstError = cause
                reportStandInError('load_cloud_assistant', cause)
                return null
              })
            : Promise.resolve(null),
      ])
      signal.throwIfAborted()
      const localDeviceId = identity?.deviceId ?? ''

      let primaryDeviceId =
        canonicalizeProjectStandInDevice(
          configuredPrimaryStandInDevice(account ?? undefined),
          localDeviceId,
          devices
        ) ?? canonicalizeProjectStandInDevice(deviceId, localDeviceId, devices)

      if (!primaryDeviceId && localDeviceId) {
        const binding = await api.binding(localDeviceId).catch(() => null)
        signal.throwIfAborted()
        if (binding?.target?.userId === userId) {
          primaryDeviceId = canonicalizeProjectStandInDevice(
            binding.target.deviceId,
            localDeviceId,
            devices
          )
        }
      }

      if (!primaryDeviceId) {
        const available = availableStandInDevices(devices)
        primaryDeviceId =
          localDeviceId ||
          (available.find(item => item.is_default) ?? available[0])?.device_id ||
          ''
      }

      const candidateDevices = new Set<string>(
        [
          primaryDeviceId,
          localDeviceId,
          ...availableStandInDevices(devices).map(
            item =>
              canonicalizeProjectStandInDevice(item.device_id, localDeviceId, devices) ??
              item.device_id
          ),
        ].filter(Boolean)
      )

      for (const definition of account?.definitions ?? []) {
        const resolved = canonicalizeProjectStandInDevice(
          definition.bot.spec?.execution_policy?.environment_id,
          localDeviceId,
          devices
        )
        if (resolved) candidateDevices.add(resolved)
      }

      const profilesByDevice = new Map<string, PersonalStandInSettings>()
      const pending = [...candidateDevices].filter(candidate => {
        if (candidate === localDeviceId) return true
        const known = findWorkbenchDevice(devices, candidate)
        return known?.status !== 'offline'
      })
      const discovered = new Set(pending)

      const enqueueDevice = (candidate: string | undefined) => {
        const resolved = canonicalizeProjectStandInDevice(candidate, localDeviceId, devices)
        if (!resolved || discovered.has(resolved)) return
        const known = findWorkbenchDevice(devices, resolved)
        if (resolved !== localDeviceId && known?.status === 'offline') return
        discovered.add(resolved)
        pending.push(resolved)
      }

      while (pending.length) {
        signal.throwIfAborted()
        const batch = pending.splice(0, 4)
        await Promise.allSettled(
          batch.map(async targetDevice => {
            try {
              const profile = await api.personalGet(userId, targetDevice, {
                deviceSettingsOnly: true,
              })
              if (signal.aborted) return
              const reportedDevice =
                canonicalizeProjectStandInDevice(
                  profile.executionDeviceId,
                  localDeviceId,
                  devices
                ) ?? profile.executionDeviceId
              if (profile.userId !== userId || reportedDevice !== targetDevice) return
              profilesByDevice.set(targetDevice, profile)
              for (const route of profile.delegationRoutes ?? []) {
                enqueueDevice(route.executionDeviceId)
              }
              for (const role of profile.roles) {
                enqueueDevice(role.executionDeviceId)
              }
            } catch (cause) {
              if (signal.aborted) return
              failedDevices.add(targetDevice)
              if (!firstError) firstError = cause
              reportStandInError('load_settings', cause, targetDevice)
            }
          })
        )
      }

      signal.throwIfAborted()

      if (!profilesByDevice.size && !account && firstError) {
        throw firstError
      }

      for (const live of pendingLiveUpdates) {
        const canonical =
          canonicalizeProjectStandInDevice(live.executionDeviceId, localDeviceId, devices) ??
          live.executionDeviceId
        if (failedDevices.has(canonical)) continue
        const existing = profilesByDevice.get(canonical)
        if (!existing || live.version >= existing.version) {
          profilesByDevice.set(canonical, live)
        }
      }
      pendingLiveUpdates.length = 0

      const assistants = buildProjectStandInAssistants({
        projectRef,
        localDeviceId,
        primaryDeviceId,
        account,
        profilesByDevice,
        failedDevices,
        devices,
        userId,
      })

      return {
        localDeviceId,
        primaryDeviceId,
        assistants,
        account,
        profilesByDevice,
        failedDevices,
        ...(firstError !== undefined ? { loadError: firstError } : {}),
      }
    },
    { refreshOnSubscribe: true }
  )

  return {
    getSnapshot: resource.getSnapshot,
    reload: resource.reload,
    subscribe(listener: () => void) {
      const stopEvents = subscribePersonalStandIn(value => {
        if (value.userId !== userId) return
        const snap = resource.getSnapshot()
        // Never abort an in-flight full reload; buffer live updates to merge once it settles.
        if (snap.status === 'loading') {
          pendingLiveUpdates.push(value)
          return
        }
        const current = snap.data
        if (snap.status !== 'ready' || !current) {
          void resource.reload()
          return
        }
        const canonicalDevice =
          canonicalizeProjectStandInDevice(
            value.executionDeviceId,
            current.localDeviceId,
            devices
          ) ?? value.executionDeviceId
        const nextProfiles = new Map(current.profilesByDevice)
        nextProfiles.set(canonicalDevice, value)
        const assistants = buildProjectStandInAssistants({
          projectRef,
          localDeviceId: current.localDeviceId,
          primaryDeviceId: current.primaryDeviceId,
          account: current.account,
          profilesByDevice: nextProfiles,
          failedDevices: current.failedDevices,
          devices,
          userId,
        })
        resource.update(() => ({
          ...current,
          profilesByDevice: nextProfiles,
          assistants,
        }))
      })
      const stopAccount = subscribePersonalAssistantAccount((account, source) => {
        if (!accountApi || source !== accountApi) return
        // A new definition can change which executors the roster needs to load.
        publishedAccount = account
        void resource.reload()
      })
      const stopQuery = resource.subscribe(listener)
      return () => {
        stopEvents()
        stopAccount()
        stopQuery()
        if (!resource.hasSubscribers()) {
          pendingLiveUpdates.length = 0
          publishedAccount = undefined
        }
      }
    },
  }
}
