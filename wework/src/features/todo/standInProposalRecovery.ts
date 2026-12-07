import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import type { StandInExecutorApi, StandInProposalInFlightStep } from '@/api/standIn'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'
import { transferredConnection } from './standInConnectionTransfer'
import {
  hasPortableSettingsChange,
  sameDevice,
  serializeRecovery,
  stripWriterIdentity,
  stripWriterProfile,
  versionConflictError,
  type ActiveTransferRecovery,
} from './standInProposalMerge'

export interface RecoveryLifecycleState {
  hasDurableRecovery: boolean
  wroteInFlightThisAttempt: boolean
  hasCompensatedBump: boolean
}

export async function persistRecoveryCheckpoint(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  recovery: ActiveTransferRecovery
): Promise<void> {
  await api.proposalTransfer(
    userId,
    deviceId,
    proposalId,
    'checkpoint',
    leaseId,
    serializeRecovery(recovery)
  )
}

export async function persistInFlightIntent(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState,
  step: StandInProposalInFlightStep
): Promise<void> {
  recovery.inFlight = step
  try {
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    lifecycle.hasDurableRecovery = true
    lifecycle.wroteInFlightThisAttempt = true
  } catch (cause) {
    recovery.inFlight = undefined
    throw cause
  }
}

function matchesSourceIdentity(
  observed: PersonalStandInSettings['primary'],
  deviceSnapshot: PersonalStandInSettings['primary'],
  projectedSnapshot: PersonalStandInSettings['primary']
): boolean {
  const normObserved = stripWriterIdentity(observed, { ignoreTaskPermissions: true })
  return (
    dequal(normObserved, stripWriterIdentity(deviceSnapshot, { ignoreTaskPermissions: true })) ||
    dequal(normObserved, stripWriterIdentity(projectedSnapshot, { ignoreTaskPermissions: true }))
  )
}

function matchesOtherRoles(
  observedRoles: readonly StandInRole[],
  deviceRoles: readonly StandInRole[],
  projectedRoles: readonly StandInRole[],
  skipRoleId?: string
): boolean {
  const deviceById = new Map(
    deviceRoles.filter(row => row.id !== skipRoleId).map(row => [row.id, row])
  )
  const projectedById = new Map(
    projectedRoles.filter(row => row.id !== skipRoleId).map(row => [row.id, row])
  )
  const observedFiltered = observedRoles.filter(row => row.id !== skipRoleId)
  const allowedIds = new Set([...deviceById.keys(), ...projectedById.keys()])
  for (const row of observedFiltered) {
    if (!allowedIds.has(row.id)) return false
    const normRow = stripWriterIdentity(row, { ignoreTaskPermissions: true })
    const matchesDevice = dequal(
      normRow,
      stripWriterIdentity(deviceById.get(row.id), { ignoreTaskPermissions: true })
    )
    const matchesProjected = dequal(
      normRow,
      stripWriterIdentity(projectedById.get(row.id), { ignoreTaskPermissions: true })
    )
    if (!matchesDevice && !matchesProjected) return false
  }
  const observedIds = new Set(observedFiltered.map(row => row.id))
  for (const id of deviceById.keys()) {
    if (!observedIds.has(id)) return false
  }
  return true
}

function matchesExpectedRedirectSource(
  observedDeviceOnly: PersonalStandInSettings,
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>
): boolean {
  const deviceBase = step.sourceDeviceSnapshot ?? step.sourceSnapshot
  if (
    !matchesSourceIdentity(
      observedDeviceOnly.primary,
      deviceBase.primary,
      step.sourceSnapshot.primary
    )
  ) {
    return false
  }
  if (!step.hadPreviousOnSource) {
    const expectedRoutes = [
      ...(deviceBase.delegationRoutes ?? []).filter(row => row.id !== step.roleId),
      {
        id: step.roleId,
        name: step.role.name,
        prompt: step.role.prompt,
        enabled: step.role.enabled,
        executionDeviceId: step.targetDeviceId,
      },
    ]
    return (
      dequal(
        stripWriterProfile({ ...observedDeviceOnly, delegationRoutes: undefined }),
        stripWriterProfile({ ...deviceBase, delegationRoutes: undefined })
      ) && dequal(observedDeviceOnly.delegationRoutes ?? [], expectedRoutes)
    )
  }
  const previousRole = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
  const devicePreviousRole = deviceBase.roles.find(row => row.id === step.roleId)
  const observedRole = observedDeviceOnly.roles.find(row => row.id === step.roleId)
  if (
    !observedRole ||
    observedRole.executionDeviceId !== step.targetDeviceId ||
    observedRole.migrationSource !== step.migrationSource
  ) {
    return false
  }
  const matchesRedirect = (candidate: StandInRole | undefined) =>
    Boolean(candidate) &&
    dequal(
      stripWriterIdentity(observedRole, { ignoreTaskPermissions: true }),
      stripWriterIdentity(
        {
          ...candidate!,
          executionDeviceId: step.targetDeviceId,
          migrationSource: step.migrationSource,
        },
        { ignoreTaskPermissions: true }
      )
    )
  if (!matchesRedirect(previousRole) && !matchesRedirect(devicePreviousRole)) return false
  return matchesOtherRoles(
    observedDeviceOnly.roles,
    deviceBase.roles,
    step.sourceSnapshot.roles,
    step.roleId
  )
}

function buildActivationDefinitionChange(
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>
): Parameters<StandInExecutorApi['personalSave']>[4] {
  const previous = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
  const copying = step.definitionChange?.copyTeam
  const hasDefinitionEdits =
    copying ||
    step.definitionChange?.permissionEdit ||
    step.definitionChange?.settingsChanged ||
    previous?.name !== step.role.name ||
    previous?.prompt !== step.role.prompt
  const baseChange =
    previous && step.definitionChange && !hasDefinitionEdits
      ? { ...step.definitionChange, executionDeviceOnly: true }
      : step.definitionChange
  return copying && baseChange
    ? { ...baseChange, copyTeam: undefined, copyTeamPrompt: undefined }
    : baseChange
}

async function finishStagedOrSyncedMoveTarget(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>,
  observedSourceVersion: number,
  recovery: ActiveTransferRecovery,
  devices?: readonly DeviceInfo[]
): Promise<void> {
  const targetDeviceOnly = await api.personalGet(userId, step.targetDeviceId, {
    deviceSettingsOnly: true,
  })
  const targetFull = await api.personalGet(userId, step.targetDeviceId)
  const targetDeviceRole = targetDeviceOnly.roles.find(row => row.id === step.roleId)
  const targetFullRole = targetFull.roles.find(row => row.id === step.roleId)
  const activateChange = buildActivationDefinitionChange(step)

  if (
    targetDeviceOnly.version === step.targetVersion + 1 &&
    targetDeviceRole?.migrationSource === step.migrationSource &&
    !targetDeviceRole.enabled
  ) {
    if (
      step.sourceSnapshot.cloudDefinitionRevision !== undefined &&
      targetFull.cloudDefinitionRevision !== undefined &&
      targetFull.cloudDefinitionRevision !== step.sourceSnapshot.cloudDefinitionRevision
    ) {
      throw versionConflictError()
    }
    const connections = targetDeviceRole.connections?.map(transferredConnection)
    const activated = await api.personalSave(
      userId,
      {
        ...targetDeviceOnly,
        cloudDefinitionRevision: targetFull.cloudDefinitionRevision,
        roles: targetDeviceOnly.roles.map(row =>
          row.id === step.roleId
            ? {
                ...row,
                enabled: step.role.enabled,
                connections,
                ...(!step.hadPreviousOnSource || activateChange?.permissionEdit
                  ? { taskPermissions: step.role.taskPermissions }
                  : {}),
              }
            : row
        ),
      },
      step.targetDeviceId,
      undefined,
      activateChange
    )
    const movedRole = activated.roles.find(row => row.id === step.roleId) ?? step.role
    recovery.movedRoles.set(step.roleId, movedRole)
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSourceVersion)
    if (recovery.expectedDeviceVersions.has(step.targetDeviceId)) {
      recovery.expectedDeviceVersions.set(step.targetDeviceId, activated.version)
    }
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }

  if (
    targetDeviceOnly.version >= step.targetVersion + 2 &&
    targetDeviceRole?.migrationSource === step.migrationSource
  ) {
    let movedRole = targetFullRole ?? targetDeviceRole
    let finalTargetVersion = targetDeviceOnly.version
    if (
      targetFullRole &&
      !sameDevice(targetFullRole.executionDeviceId, step.targetDeviceId, devices) &&
      step.sourceSnapshot.cloudDefinitionRevision !== undefined &&
      targetFull.cloudDefinitionRevision === step.sourceSnapshot.cloudDefinitionRevision
    ) {
      const synced = await api.personalSave(
        userId,
        {
          ...targetDeviceOnly,
          cloudDefinitionRevision: targetFull.cloudDefinitionRevision,
          roles: targetDeviceOnly.roles.map(row =>
            row.id === step.roleId
              ? {
                  ...row,
                  ...(!step.hadPreviousOnSource || activateChange?.permissionEdit
                    ? { taskPermissions: step.role.taskPermissions }
                    : {}),
                }
              : row
          ),
        },
        step.targetDeviceId,
        undefined,
        activateChange
      )
      movedRole = synced.roles.find(row => row.id === step.roleId) ?? movedRole
      finalTargetVersion = synced.version
    }
    recovery.movedRoles.set(step.roleId, movedRole)
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSourceVersion)
    if (recovery.expectedDeviceVersions.has(step.targetDeviceId)) {
      recovery.expectedDeviceVersions.set(step.targetDeviceId, finalTargetVersion)
    }
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }

  throw versionConflictError()
}

async function reconcileInFlightMoveRole(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>,
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState,
  devices?: readonly DeviceInfo[]
): Promise<void> {
  const deviceBase = step.sourceDeviceSnapshot ?? step.sourceSnapshot
  const observedSource = await api.personalGet(userId, step.sourceDeviceId, {
    deviceSettingsOnly: true,
  })
  if (observedSource.version === step.sourceVersion) {
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }
  if (
    observedSource.version > step.sourceVersion &&
    dequal(stripWriterProfile(observedSource), stripWriterProfile(deviceBase))
  ) {
    const observedTarget = await api.personalGet(userId, step.targetDeviceId, {
      deviceSettingsOnly: true,
    })
    if (
      observedTarget.roles.some(
        row => row.id === step.roleId && row.migrationSource === step.migrationSource && row.enabled
      )
    ) {
      throw versionConflictError()
    }
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSource.version)
    lifecycle.hasCompensatedBump = true
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }
  if (step.sameBackendDevice) {
    const expectedSameDevice: PersonalStandInSettings = {
      ...deviceBase,
      roles: deviceBase.roles.map(row =>
        row.id === step.roleId
          ? {
              ...step.role,
              previousExecutionDevices: [
                ...new Set([...(row.previousExecutionDevices ?? []), step.sourceDeviceId]),
              ],
            }
          : row
      ),
    }
    if (
      observedSource.version === step.sourceVersion + 1 &&
      dequal(
        stripWriterProfile(observedSource, { ignoreTaskPermissions: true }),
        stripWriterProfile(expectedSameDevice, { ignoreTaskPermissions: true })
      )
    ) {
      const observedFull = await api.personalGet(userId, step.sourceDeviceId)
      const movedRole = observedFull.roles.find(row => row.id === step.roleId) ?? step.role
      recovery.movedRoles.set(step.roleId, movedRole)
      recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSource.version)
      recovery.inFlight = undefined
      await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
      return
    }
    throw versionConflictError()
  }
  if (
    observedSource.version !== step.sourceVersion + 1 ||
    !matchesExpectedRedirectSource(observedSource, step)
  ) {
    throw versionConflictError()
  }
  await finishStagedOrSyncedMoveTarget(
    api,
    userId,
    deviceId,
    proposalId,
    leaseId,
    step,
    observedSource.version,
    recovery,
    devices
  )
}

function matchesPostSaveLocalSettings(
  observed: PersonalStandInSettings,
  step: Extract<
    StandInProposalInFlightStep,
    { kind: 'local_primary' | 'local_role' | 'remove_local_role' }
  >
): boolean {
  const deviceBase = step.sourceDeviceSnapshot ?? step.sourceSnapshot
  if (step.kind === 'local_primary') {
    const primaryMatches = dequal(
      stripWriterIdentity(observed.primary, { ignoreTaskPermissions: true }),
      stripWriterIdentity(step.primary, { ignoreTaskPermissions: true })
    )
    return (
      primaryMatches &&
      matchesOtherRoles(observed.roles, deviceBase.roles, step.sourceSnapshot.roles)
    )
  }
  if (!matchesSourceIdentity(observed.primary, deviceBase.primary, step.sourceSnapshot.primary)) {
    return false
  }
  if (step.kind === 'remove_local_role') {
    return (
      !observed.roles.some(row => row.id === step.roleId) &&
      matchesOtherRoles(observed.roles, deviceBase.roles, step.sourceSnapshot.roles, step.roleId)
    )
  }
  const observedTarget = observed.roles.find(row => row.id === step.roleId)
  if (
    !observedTarget ||
    !dequal(
      stripWriterIdentity(observedTarget, { ignoreTaskPermissions: true }),
      stripWriterIdentity(step.role, { ignoreTaskPermissions: true })
    )
  ) {
    return false
  }
  return matchesOtherRoles(observed.roles, deviceBase.roles, step.sourceSnapshot.roles, step.roleId)
}

async function syncLocalCloudIfPending(
  api: StandInExecutorApi,
  userId: number,
  observedVersion: number,
  step: Extract<
    StandInProposalInFlightStep,
    { kind: 'local_primary' | 'local_role' | 'remove_local_role' }
  >
): Promise<number> {
  const observedFull = await api.personalGet(userId, step.deviceId)
  const cloudUnchanged =
    step.sourceSnapshot.cloudDefinitionRevision !== undefined &&
    observedFull.cloudDefinitionRevision === step.sourceSnapshot.cloudDefinitionRevision
  if (!cloudUnchanged) return observedVersion
  if (
    step.kind === 'local_primary' &&
    step.primary &&
    !dequal(
      stripWriterIdentity(observedFull.primary, { ignoreTaskPermissions: true }),
      stripWriterIdentity(step.primary, { ignoreTaskPermissions: true })
    )
  ) {
    const synced = await api.personalSave(
      userId,
      { ...observedFull, primary: step.primary },
      step.deviceId,
      undefined,
      {
        kind: 'update',
        roleId: '@primary',
        ...(hasPortableSettingsChange(observedFull.primary, step.primary)
          ? { settingsChanged: true }
          : {}),
      }
    )
    return synced.version
  }
  if (step.kind === 'local_role') {
    const fullRole = observedFull.roles.find(row => row.id === step.roleId)
    if (
      !fullRole ||
      !dequal(
        stripWriterIdentity(fullRole, { ignoreTaskPermissions: true }),
        stripWriterIdentity(step.role, { ignoreTaskPermissions: true })
      )
    ) {
      const synced = await api.personalSave(
        userId,
        {
          ...observedFull,
          roles: fullRole
            ? observedFull.roles.map(row => (row.id === step.roleId ? step.role : row))
            : [...observedFull.roles, step.role],
        },
        step.deviceId,
        undefined,
        {
          kind: step.hadPrevious ? 'update' : 'create',
          roleId: step.roleId,
          ...(step.hadPrevious && hasPortableSettingsChange(fullRole, step.role)
            ? { settingsChanged: true }
            : {}),
        }
      )
      return synced.version
    }
  }
  if (step.kind === 'remove_local_role' && observedFull.roles.some(row => row.id === step.roleId)) {
    const synced = await api.personalSave(
      userId,
      { ...observedFull, roles: observedFull.roles.filter(row => row.id !== step.roleId) },
      step.deviceId,
      undefined,
      { kind: 'delete', roleId: step.roleId }
    )
    return synced.version
  }
  return observedVersion
}

export async function reconcileInFlightStep(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState,
  devices?: readonly DeviceInfo[],
  currentPrimaryDeviceId?: string
): Promise<void> {
  const step = recovery.inFlight
  if (!step) return
  if (step.kind === 'move_role') {
    await reconcileInFlightMoveRole(
      api,
      userId,
      deviceId,
      proposalId,
      leaseId,
      step,
      recovery,
      lifecycle,
      devices
    )
    return
  }
  if (step.kind === 'bind_primary') {
    if (
      currentPrimaryDeviceId &&
      sameDevice(currentPrimaryDeviceId, step.targetDeviceId, devices)
    ) {
      recovery.primaryBound = true
      recovery.inFlight = undefined
      await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
      return
    }
    if (
      !currentPrimaryDeviceId ||
      sameDevice(currentPrimaryDeviceId, step.sourceDeviceId, devices)
    ) {
      recovery.inFlight = undefined
      await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
      return
    }
    throw versionConflictError()
  }

  const observed = await api.personalGet(userId, step.deviceId, { deviceSettingsOnly: true })
  if (observed.version === step.sourceVersion) {
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }
  if (observed.version === step.sourceVersion + 1 && matchesPostSaveLocalSettings(observed, step)) {
    const finalVersion = await syncLocalCloudIfPending(api, userId, observed.version, step)
    if (step.kind === 'local_primary') recovery.appliedPrimary = true
    else if (step.kind === 'local_role') recovery.appliedLocalRoleIds.add(step.roleId)
    else recovery.removedLocalRoleIds.add(step.roleId)
    recovery.expectedDeviceVersions.set(step.deviceId, finalVersion)
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }
  throw versionConflictError()
}

export async function reconcileFailedMoveRole(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>,
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState,
  cause: unknown
): Promise<void> {
  if ((cause as { code?: string } | null)?.code === 'stand_in_role_device_incomplete') return
  const deviceBase = step.sourceDeviceSnapshot ?? step.sourceSnapshot
  const observed = await api
    .personalGet(userId, step.sourceDeviceId, { deviceSettingsOnly: true })
    .catch(() => null)
  if (!observed) return
  if (observed.version === step.sourceVersion) {
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery).catch(
      () => {}
    )
    return
  }
  if (
    observed.version > step.sourceVersion &&
    dequal(stripWriterProfile(observed), stripWriterProfile(deviceBase))
  ) {
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observed.version)
    recovery.inFlight = undefined
    lifecycle.hasDurableRecovery = true
    lifecycle.hasCompensatedBump = true
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery).catch(
      () => {}
    )
  }
}

export async function clearUncommittedLocalInFlight(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  expectedVersion: number,
  recovery: ActiveTransferRecovery
): Promise<void> {
  const observed = await api
    .personalGet(userId, deviceId, { deviceSettingsOnly: true })
    .catch(() => null)
  if (observed && observed.version === expectedVersion) {
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery).catch(
      () => {}
    )
  }
}
