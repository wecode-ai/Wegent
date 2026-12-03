import { LOCAL_USER } from '@/api/local/localSession'
import {
  assistantDefinitionName,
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
import { findWorkbenchDevice, getWorkbenchDeviceIds } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { resolveAssistantExecutionDevice } from './personalAssistantDeviceSettings'
import {
  configuredPrimaryStandInDevice,
  resolveReachableStandInDevice,
} from './standInAccountInstanceSource'
import { availableStandInDevices } from './standInDevices'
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
  devices,
  userId,
}: {
  projectRef: StandInProjectRef
  localDeviceId: string
  primaryDeviceId: string
  account: PersonalAssistantAccount | null
  profilesByDevice: ReadonlyMap<string, PersonalStandInSettings>
  devices: DeviceInfo[]
  userId: number
}): ProjectStandInAssistant[] {
  const knownDevices = new Set(
    [primaryDeviceId, localDeviceId, ...devices.flatMap(getWorkbenchDeviceIds)].filter(Boolean)
  )
  const isKnownDevice = (id: string) => knownDevices.has(id)
  const configuredPrimary = configuredPrimaryStandInDevice(account ?? undefined)
  const assistants: ProjectStandInAssistant[] = []

  if (primaryDeviceId) {
    const primaryProfile = profilesByDevice.get(primaryDeviceId)
    const stopped = Boolean(primaryProfile?.lifecycle?.status)
    const reachable = Boolean(primaryProfile) && !stopped
    const localProjectUnavailable =
      projectRef.store === 'local' && primaryDeviceId !== localDeviceId
    const primaryIdentity = primaryProfile?.primary
    const primaryDefinition = account?.definitions.find(entry => entry.roleId === '@primary')
    assistants.push({
      id: '@primary',
      isPrimary: true,
      deviceId: primaryDeviceId,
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
    const targetDevice = resolveAssistantExecutionDevice(
      definition.bot.spec?.execution_policy?.environment_id,
      configuredPrimary,
      primaryDeviceId,
      isKnownDevice
    )
    if (!targetDevice) continue
    const profile = profilesByDevice.get(targetDevice)
    const role = profile?.roles.find(item => item.id === definition.roleId)
    const stopped = Boolean(profile?.lifecycle?.status)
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
    ...new Set([primaryDeviceId, localDeviceId, ...[...profilesByDevice.keys()].sort()]),
  ].filter(Boolean)

  for (const device of orderedDevices) {
    const profile = profilesByDevice.get(device)
    if (!profile) continue
    const stopped = Boolean(profile.lifecycle?.status)
    for (const role of profile.roles) {
      if (retired.has(role.id)) continue
      if (device !== primaryDeviceId && !role.name && !role.prompt && !role.enabled) continue
      const ownerDevice = role.executionDeviceId || device
      if (ownerDevice !== device && profilesByDevice.has(ownerDevice)) continue
      const key = role.migrationSource ?? JSON.stringify([ownerDevice, userId, role.id])
      const deviceRoleKey = `${ownerDevice}:${role.id}`
      if (seenKeys.has(key) || seenDeviceRoles.has(deviceRoleKey)) continue
      seenKeys.add(key)
      seenDeviceRoles.add(deviceRoleKey)
      const ownerProfile = profilesByDevice.get(ownerDevice) ?? profile
      const ownerStopped = Boolean(ownerProfile.lifecycle?.status) || stopped
      const reachable = !ownerStopped
      const localProjectUnavailable = projectRef.store === 'local' && ownerDevice !== localDeviceId
      assistants.push({
        id: role.id,
        isPrimary: false,
        deviceId: ownerDevice,
        name: role.name,
        prompt: role.prompt,
        enabledForProject: Boolean(
          reachable &&
          !localProjectUnavailable &&
          role.enabled &&
          roleIncludesProject(role, projectRef)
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
    .map(item => `${item.device_id}:${item.status}`)
    .sort()
    .join('\n')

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
      const [identity, account] = await Promise.all([
        identify?.() ?? Promise.resolve(null),
        accountApi ? accountApi.get(signal).catch(() => null) : Promise.resolve(null),
      ])
      signal.throwIfAborted()
      const localDeviceId = identity?.deviceId ?? ''

      let primaryDeviceId =
        resolveReachableStandInDevice(
          configuredPrimaryStandInDevice(account ?? undefined),
          localDeviceId,
          devices
        ) ?? resolveReachableStandInDevice(deviceId, localDeviceId, devices)

      if (!primaryDeviceId && localDeviceId) {
        const binding = await api.binding(localDeviceId).catch(() => null)
        signal.throwIfAborted()
        if (binding?.target?.userId === userId) {
          primaryDeviceId = resolveReachableStandInDevice(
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
          ...availableStandInDevices(devices).map(item => item.device_id),
        ].filter(Boolean)
      )

      for (const definition of account?.definitions ?? []) {
        const resolved = resolveReachableStandInDevice(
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
      let firstError: unknown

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
              if (profile.userId !== userId || profile.executionDeviceId !== targetDevice) return
              profilesByDevice.set(targetDevice, profile)
              for (const route of profile.delegationRoutes ?? []) {
                const routeDevice = resolveReachableStandInDevice(
                  route.executionDeviceId,
                  localDeviceId,
                  devices
                )
                if (!routeDevice || discovered.has(routeDevice)) continue
                const known = findWorkbenchDevice(devices, routeDevice)
                if (routeDevice !== localDeviceId && known?.status === 'offline') continue
                discovered.add(routeDevice)
                pending.push(routeDevice)
              }
            } catch (cause) {
              if (!firstError) firstError = cause
            }
          })
        )
      }

      if (!profilesByDevice.size && !account && firstError) {
        throw firstError
      }

      const assistants = buildProjectStandInAssistants({
        projectRef,
        localDeviceId,
        primaryDeviceId,
        account,
        profilesByDevice,
        devices,
        userId,
      })

      return {
        localDeviceId,
        primaryDeviceId,
        assistants,
        account,
        profilesByDevice,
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
        const current = resource.getSnapshot().data
        if (!current) {
          void resource.reload()
          return
        }
        const nextProfiles = new Map(current.profilesByDevice)
        nextProfiles.set(value.executionDeviceId, value)
        const assistants = buildProjectStandInAssistants({
          projectRef,
          localDeviceId: current.localDeviceId,
          primaryDeviceId: current.primaryDeviceId,
          account: current.account,
          profilesByDevice: nextProfiles,
          devices,
          userId,
        })
        resource.update(() => ({
          ...current,
          profilesByDevice: nextProfiles,
          assistants,
        }))
      })
      const stopQuery = resource.subscribe(listener)
      return () => {
        stopEvents()
        stopQuery()
      }
    },
  }
}
