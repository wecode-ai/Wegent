import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import type { StandInExecutorApi, StandInProposal } from '@/api/standIn'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'
import { saveStandInRoleDevice } from './saveStandInRoleDevice'
import { checkTargetConnectionProviders } from './standInConnectionTransfer'

export interface StandInProposalResolution {
  saved: PersonalStandInSettings
  movedRoles: Array<{ id: string; targetDeviceId: string; role: StandInRole }>
  targetPrimaryDeviceId?: string
}

interface CrossDeviceRolePlan {
  proposed: StandInRole
  previous?: StandInRole
}

function sameDevice(a: string, b: string, devices?: readonly DeviceInfo[]): boolean {
  if (a === b) return true
  if (!devices?.length) return false
  const list = [...devices]
  const first = findWorkbenchDevice(list, a)
  const second = findWorkbenchDevice(list, b)
  return Boolean(first && second && first.device_id === second.device_id)
}

function stripDeviceSpecificFields(role: StandInRole): StandInRole {
  const next = { ...role }
  delete next.model
  delete next.modelOptions
  delete next.workspace
  delete next.taskPermissions
  return next
}

function findCrossDeviceRoles(
  before: PersonalStandInSettings,
  proposed: PersonalStandInSettings,
  sourceDevice: string,
  devices?: readonly DeviceInfo[]
): CrossDeviceRolePlan[] {
  const previousById = new Map(before.roles.map(role => [role.id, role]))
  const moved: CrossDeviceRolePlan[] = []
  for (const role of proposed.roles) {
    const previous = previousById.get(role.id)
    const changed = previous
      ? !sameDevice(role.executionDeviceId, previous.executionDeviceId, devices)
      : !sameDevice(role.executionDeviceId, sourceDevice, devices)
    if (changed) moved.push({ proposed: role, previous })
  }
  return moved
}

function assertDeviceOnline(devices: readonly DeviceInfo[] | undefined, deviceId: string) {
  if (devices && findWorkbenchDevice([...devices], deviceId)?.status === 'offline') {
    throw Object.assign(new Error('Device offline'), { code: 'device_offline' })
  }
}

async function resolveMoveOrigin(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  plan: CrossDeviceRolePlan,
  devices?: readonly DeviceInfo[]
): Promise<{
  sourceDevice: string
  source: PersonalStandInSettings
  previous?: StandInRole
  role: StandInRole
}> {
  const current = await api.personalGet(userId, deviceId)
  const localPrevious = current.roles.find(row => row.id === plan.proposed.id)
  if (localPrevious && !sameDevice(localPrevious.executionDeviceId, deviceId, devices)) {
    const remoteDevice = localPrevious.executionDeviceId
    // Never swallow a failed remote read and fall back to a stale redirect stub.
    const remoteSource = await api.personalGet(userId, remoteDevice)
    const remoteRole = remoteSource.roles.find(row => row.id === plan.proposed.id)
    if (remoteRole) {
      const merged: StandInRole = stripDeviceSpecificFields({
        ...remoteRole,
        name:
          plan.previous && plan.proposed.name === plan.previous.name
            ? remoteRole.name
            : plan.proposed.name,
        prompt:
          plan.previous && plan.proposed.prompt === plan.previous.prompt
            ? remoteRole.prompt
            : plan.proposed.prompt,
        enabled:
          plan.previous && plan.proposed.enabled === plan.previous.enabled
            ? remoteRole.enabled
            : plan.proposed.enabled,
        executionDeviceId: plan.proposed.executionDeviceId,
      })
      return {
        sourceDevice: remoteDevice,
        source: remoteSource,
        previous: remoteRole,
        role: merged,
      }
    }
  }
  const role = stripDeviceSpecificFields({
    ...plan.proposed,
    ...(localPrevious?.teamRef !== undefined && plan.proposed.teamRef === undefined
      ? { teamRef: localPrevious.teamRef }
      : {}),
    ...(localPrevious?.migrationSource ? { migrationSource: localPrevious.migrationSource } : {}),
  })
  const resolvedRole: StandInRole =
    !localPrevious && !role.migrationSource
      ? { ...role, taskPermissions: { permissionMode: 'full-access' } }
      : role
  return { sourceDevice: deviceId, source: current, previous: localPrevious, role: resolvedRole }
}

async function applyRemainingLocalChanges(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  before: PersonalStandInSettings,
  proposed: PersonalStandInSettings,
  movedIds: ReadonlySet<string>
): Promise<void> {
  const beforeById = new Map(before.roles.map(role => [role.id, role]))
  const primaryChanged = !dequal(before.primary, proposed.primary)
  const removedIds = before.roles
    .filter(role => !proposed.roles.some(row => row.id === role.id))
    .map(role => role.id)
  const localChanged = proposed.roles.filter(role => {
    if (movedIds.has(role.id)) return false
    const previous = beforeById.get(role.id)
    return !dequal({ ...role, version: undefined }, { ...previous, version: undefined })
  })
  if (!primaryChanged && !removedIds.length && !localChanged.length) return

  let latest = await api.personalGet(userId, deviceId)
  if (primaryChanged) {
    latest = await api.personalSave(
      userId,
      { ...latest, primary: proposed.primary },
      deviceId,
      undefined,
      { kind: 'update', roleId: '@primary' }
    )
  }
  for (const role of localChanged) {
    const exists = latest.roles.some(row => row.id === role.id)
    const nextRole: StandInRole =
      !exists && !role.migrationSource && !role.taskPermissions
        ? { ...role, taskPermissions: { permissionMode: 'full-access' } }
        : role
    latest = await api.personalSave(
      userId,
      {
        ...latest,
        roles: exists
          ? latest.roles.map(row => (row.id === role.id ? nextRole : row))
          : [...latest.roles, nextRole],
      },
      deviceId,
      undefined,
      { kind: exists ? 'update' : 'create', roleId: role.id }
    )
  }
  for (const id of removedIds) {
    if (!latest.roles.some(row => row.id === id)) continue
    latest = await api.personalSave(
      userId,
      { ...latest, roles: latest.roles.filter(row => row.id !== id) },
      deviceId,
      undefined,
      { kind: 'delete', roleId: id }
    )
  }
}

/** Apply a stand-in proposal, routing cross-device changes through real device transfer. */
export async function resolveStandInProposal({
  api,
  userId,
  deviceId,
  proposal,
  accept,
  devices,
  onBindPrimaryDevice,
}: {
  api: StandInExecutorApi
  userId: number
  deviceId: string
  proposal: StandInProposal
  accept: boolean
  devices?: readonly DeviceInfo[]
  onBindPrimaryDevice?: (targetDeviceId: string) => Promise<void>
}): Promise<StandInProposalResolution> {
  if (!accept || proposal.id.startsWith('ghost:')) {
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, accept)
    return { saved, movedRoles: [] }
  }
  const before = await api.personalGet(userId, deviceId)
  const targetPrimaryDeviceId =
    proposal.targetPrimaryDeviceId && !sameDevice(proposal.targetPrimaryDeviceId, deviceId, devices)
      ? proposal.targetPrimaryDeviceId
      : undefined
  const crossDeviceRoles = findCrossDeviceRoles(before, proposal.settings, deviceId, devices)
  if (!crossDeviceRoles.length && !targetPrimaryDeviceId) {
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, true)
    return { saved, movedRoles: [] }
  }
  if (before.version !== proposal.settings.version) {
    throw Object.assign(new Error('The source profile changed'), { code: 'version_conflict' })
  }
  for (const plan of crossDeviceRoles) {
    assertDeviceOnline(devices, plan.proposed.executionDeviceId)
  }
  if (targetPrimaryDeviceId) {
    assertDeviceOnline(devices, targetPrimaryDeviceId)
    if (!onBindPrimaryDevice) {
      throw Object.assign(new Error('Primary execution device switching is unavailable'), {
        code: 'stand_in_unavailable',
      })
    }
    await api.personalGet(userId, targetPrimaryDeviceId, { deviceSettingsOnly: true })
  }
  for (const plan of crossDeviceRoles) {
    await api.personalGet(userId, plan.proposed.executionDeviceId, { deviceSettingsOnly: true })
    await checkTargetConnectionProviders(
      api,
      plan.proposed.executionDeviceId,
      plan.proposed.connections
    )
  }
  const movedRoles: StandInProposalResolution['movedRoles'] = []
  for (const plan of crossDeviceRoles) {
    const origin = await resolveMoveOrigin(api, userId, deviceId, plan, devices)
    const draft: PersonalStandInSettings = origin.previous
      ? {
          ...origin.source,
          roles: origin.source.roles.map(row => (row.id === origin.role.id ? origin.role : row)),
        }
      : {
          ...origin.source,
          roles: [...origin.source.roles, origin.role],
        }
    const copyTeam = Boolean(
      origin.previous?.teamRef && origin.previous.prompt !== origin.role.prompt
    )
    const moved = await saveStandInRoleDevice(api, {
      userId,
      sourceDevice: origin.sourceDevice,
      source: origin.source,
      draft,
      role: origin.role,
      definitionChange: {
        ...(copyTeam ? { copyTeam: true, copyTeamPrompt: true } : {}),
        kind: origin.previous ? 'update' : 'create',
        roleId: origin.role.id,
      },
    })
    movedRoles.push({ id: moved.id, targetDeviceId: moved.executionDeviceId, role: moved })
  }
  const movedIds = new Set(movedRoles.map(item => item.id))
  await applyRemainingLocalChanges(api, userId, deviceId, before, proposal.settings, movedIds)
  if (targetPrimaryDeviceId && onBindPrimaryDevice) {
    await onBindPrimaryDevice(targetPrimaryDeviceId)
  }
  const suppressContinuation = Boolean(
    targetPrimaryDeviceId || (proposal.roleId && movedIds.has(proposal.roleId))
  )
  const settled = await api.resolveProposal(userId, deviceId, proposal.id, true, undefined, {
    skipSettingsSave: true,
    suppressContinuation,
  })
  const movedById = new Map(movedRoles.map(item => [item.id, item.role]))
  const appliedRoles = settled.roles.map(role => movedById.get(role.id) ?? role)
  for (const [id, role] of movedById) {
    if (!appliedRoles.some(row => row.id === id)) appliedRoles.push(role)
  }
  return {
    saved: { ...settled, roles: appliedRoles },
    movedRoles,
    targetPrimaryDeviceId,
  }
}
