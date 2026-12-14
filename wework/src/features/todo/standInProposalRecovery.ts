import type {
  PersonalStandInSettings,
  StandInRole,
  StandInIdentity,
  StandInSourceConnection,
} from '@/api/personalStandIn'
import { assistantNativeModel } from '@/api/personalAssistantAccount'
import type { StandInExecutorApi, StandInProposalInFlightStep } from '@/api/standIn'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'
import { transferredConnection } from './standInConnectionTransfer'
import {
  cloudRoleFieldsMatch,
  mergeCloudPortableFields,
  planRoleCloudMerge,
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

function normalizeTransferredConnections(
  connections: readonly StandInSourceConnection[] | undefined
): Array<Record<string, unknown>> | undefined {
  if (!connections?.length) return undefined
  return connections.map(item => {
    const next: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) }
    delete next.enabledAfter
    delete next.pendingTakeover
    delete next.boundary
    delete next.subscriptionId
    delete next.generation
    delete next.resumePending
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key]
    }
    return next
  })
}

function matchesExpectedTargetRole(
  targetRole: StandInRole,
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>,
  mode: 'staged' | 'activated',
  isCloudBacked: boolean,
  devices?: readonly DeviceInfo[],
  targetFullRole?: StandInRole,
  prevRole?: StandInRole
): boolean {
  const allowMergedCloud = Boolean(
    mode === 'activated' && isCloudBacked && step.hadPreviousOnSource && targetFullRole && prevRole
  )
  const matchesField = (actual: unknown, wanted: unknown, prev: unknown, live: unknown) =>
    dequal(actual, wanted) || (allowMergedCloud && dequal(wanted, prev) && dequal(actual, live))
  const enabledOk =
    mode === 'staged' ? targetRole.enabled === false : targetRole.enabled === step.role.enabled
  if (
    targetRole.id !== step.roleId ||
    !sameDevice(targetRole.executionDeviceId, step.targetDeviceId, devices) ||
    targetRole.migrationSource !== step.migrationSource ||
    !enabledOk
  ) {
    return false
  }
  const expectedPrompt =
    step.sourceSnapshot.roles.find(row => row.id === step.roleId)?.teamRef?.startsWith('LA-') &&
    !step.definitionChange?.copyTeam
      ? targetRole.prompt
      : step.role.prompt
  const collabMatches =
    dequal(targetRole.collaboration, step.role.collaboration) ||
    (allowMergedCloud &&
      Boolean(targetRole.collaboration) &&
      Boolean(step.role.collaboration) &&
      dequal(step.role.collaboration?.policy, prevRole?.collaboration?.policy) &&
      dequal(
        { ...targetRole.collaboration, policy: undefined },
        { ...step.role.collaboration, policy: undefined }
      ) &&
      dequal(targetRole.collaboration?.policy, targetFullRole?.collaboration?.policy))
  if (
    !matchesField(targetRole.name, step.role.name, prevRole?.name, targetFullRole?.name) ||
    !matchesField(targetRole.prompt, expectedPrompt, prevRole?.prompt, targetFullRole?.prompt) ||
    !matchesField(
      targetRole.preferences ?? '',
      step.role.preferences ?? '',
      prevRole?.preferences ?? '',
      targetFullRole?.preferences ?? ''
    ) ||
    !matchesField(
      targetRole.goalMode,
      step.role.goalMode,
      prevRole?.goalMode,
      targetFullRole?.goalMode
    ) ||
    !matchesField(
      targetRole.channelTaskPolicy,
      step.role.channelTaskPolicy,
      prevRole?.channelTaskPolicy,
      targetFullRole?.channelTaskPolicy
    ) ||
    !collabMatches ||
    !matchesField(
      targetRole.calendar,
      step.role.calendar,
      prevRole?.calendar,
      targetFullRole?.calendar
    ) ||
    !dequal(
      normalizeTransferredConnections(targetRole.connections),
      normalizeTransferredConnections(step.role.connections)
    )
  ) {
    return false
  }
  if (
    mode === 'activated' &&
    !isCloudBacked &&
    (!step.hadPreviousOnSource || step.definitionChange?.permissionEdit) &&
    !dequal(targetRole.taskPermissions, step.role.taskPermissions)
  ) {
    return false
  }
  return true
}

async function reconcileRoleCloudSync(
  api: StandInExecutorApi,
  userId: number,
  targetDeviceId: string,
  observedFull: PersonalStandInSettings,
  prevRole: StandInRole | undefined,
  wantedRole: StandInRole,
  hadPrevious: boolean,
  devices?: readonly DeviceInfo[],
  recoveredModel?: NonNullable<Parameters<StandInExecutorApi['personalSave']>[4]>['recoveredModel']
): Promise<StandInRole | undefined> {
  if (observedFull.cloudDefinitionRevision === undefined) {
    return observedFull.roles.find(row => row.id === wantedRole.id)
  }
  const liveRole = observedFull.roles.find(row => row.id === wantedRole.id)
  if (!hadPrevious) {
    if (liveRole) {
      const nonPermissionMatch = cloudRoleFieldsMatch(
        { ...liveRole, taskPermissions: wantedRole.taskPermissions },
        wantedRole,
        devices
      )
      if (
        !nonPermissionMatch ||
        (liveRole.taskPermissions !== undefined &&
          !dequal(liveRole.taskPermissions, wantedRole.taskPermissions))
      ) {
        throw versionConflictError()
      }
      // If cloud already projects this role's permissions (or it matches completely in a mock
      // without separate cloud permissions), skip only when taskPermissions already match;
      // otherwise cloudOnly create is an idempotent no-op when synced and repairs missing cloud defs.
      if (
        !recoveredModel &&
        wantedRole.taskPermissions !== undefined &&
        dequal(liveRole.taskPermissions, wantedRole.taskPermissions)
      ) {
        return liveRole
      }
    }
    const roles = liveRole
      ? observedFull.roles.map(row => (row.id === wantedRole.id ? wantedRole : row))
      : [...observedFull.roles, wantedRole]
    const synced = await api.personalSave(
      userId,
      { ...observedFull, roles },
      targetDeviceId,
      undefined,
      {
        kind: 'create',
        roleId: wantedRole.id,
        cloudOnly: true,
        ...(recoveredModel && { recoveredModel }),
      }
    )
    return synced.roles.find(row => row.id === wantedRole.id) ?? wantedRole
  }
  if (!liveRole || !prevRole) throw versionConflictError()
  const { merged, needsSync, nonDeviceCloudChanged, portableChanged } = planRoleCloudMerge(
    liveRole,
    wantedRole,
    prevRole,
    devices
  )
  if (!needsSync && !recoveredModel) return liveRole
  const executionDeviceOnly = !nonDeviceCloudChanged && !portableChanged && !recoveredModel
  const synced = await api.personalSave(
    userId,
    {
      ...observedFull,
      roles: observedFull.roles.map(row => (row.id === wantedRole.id ? merged : row)),
    },
    targetDeviceId,
    undefined,
    {
      kind: 'update',
      roleId: wantedRole.id,
      ...(portableChanged ? { settingsChanged: true } : {}),
      ...(executionDeviceOnly ? { executionDeviceOnly: true } : {}),
      ...(recoveredModel && { recoveredModel }),
      cloudOnly: true,
    }
  )
  return synced.roles.find(row => row.id === wantedRole.id) ?? merged
}

function recoveredNativeModel(
  before: StandInIdentity | StandInRole | undefined,
  saved: StandInIdentity | StandInRole | undefined
) {
  if (!saved || saved.teamRef || saved.model === undefined) return
  const beforeModel = before?.teamRef ? undefined : assistantNativeModel(before?.model)
  const afterModel = assistantNativeModel(saved.model)
  if (dequal(beforeModel, afterModel)) return
  return { before: beforeModel, after: afterModel }
}

async function reconcileLocalStepCloudSync(
  api: StandInExecutorApi,
  userId: number,
  observedFull: PersonalStandInSettings,
  observedDevice: PersonalStandInSettings,
  step: Extract<
    StandInProposalInFlightStep,
    { kind: 'local_primary' | 'local_role' | 'remove_local_role' }
  >
): Promise<void> {
  if (observedFull.cloudDefinitionRevision === undefined) return
  if (step.kind === 'local_primary') {
    const livePrimary = observedFull.primary
    const wantedPrimary = step.primary
    const prevPrimary = step.sourceSnapshot.primary
    if (!livePrimary || !wantedPrimary) throw versionConflictError()
    const {
      merged,
      needsSync: portableNeedsSync,
      portableChanged,
    } = mergeCloudPortableFields(livePrimary, wantedPrimary, prevPrimary)
    let needsSync = portableNeedsSync
    if (wantedPrimary.prompt !== prevPrimary?.prompt) {
      if (livePrimary.prompt !== wantedPrimary.prompt) {
        if (livePrimary.prompt !== prevPrimary?.prompt) throw versionConflictError()
        merged.prompt = wantedPrimary.prompt
        needsSync = true
      }
    }
    const recoveredModel = recoveredNativeModel(prevPrimary, observedDevice.primary)
    if (!needsSync && !recoveredModel) return
    await api.personalSave(userId, { ...observedFull, primary: merged }, step.deviceId, undefined, {
      kind: 'update',
      roleId: '@primary',
      ...(portableChanged ? { settingsChanged: true } : {}),
      ...(recoveredModel && { recoveredModel }),
      cloudOnly: true,
    })
    return
  }
  if (step.kind === 'local_role') {
    const prevRole = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
    const observedRole = observedDevice.roles.find(row => row.id === step.roleId)
    const recoveredModel =
      observedRole?.executionDeviceId === observedDevice.executionDeviceId
        ? recoveredNativeModel(prevRole, observedRole)
        : undefined
    await reconcileRoleCloudSync(
      api,
      userId,
      step.deviceId,
      observedFull,
      prevRole,
      step.role,
      step.hadPrevious,
      undefined,
      recoveredModel
    )
    return
  }
  const liveRole = observedFull.roles.find(row => row.id === step.roleId)
  if (!liveRole) return
  const prevRole = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
  if (prevRole && !cloudRoleFieldsMatch(liveRole, prevRole)) {
    throw versionConflictError()
  }
  await api.personalSave(
    userId,
    { ...observedFull, roles: observedFull.roles.filter(row => row.id !== step.roleId) },
    step.deviceId,
    undefined,
    { kind: 'delete', roleId: step.roleId, cloudOnly: true }
  )
}

function buildActivationDefinitionChange(
  step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }>,
  nonDeviceCloudChanged: boolean,
  portableChanged: boolean
): Parameters<StandInExecutorApi['personalSave']>[4] {
  const copying = step.definitionChange?.copyTeam
  const baseChange = step.definitionChange
    ? {
        ...step.definitionChange,
        ...(portableChanged ? { settingsChanged: true } : {}),
        ...(step.hadPreviousOnSource &&
        !copying &&
        !step.definitionChange.permissionEdit &&
        !nonDeviceCloudChanged &&
        !portableChanged
          ? { executionDeviceOnly: true }
          : {}),
      }
    : undefined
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
  if (targetFull.version !== targetDeviceOnly.version) {
    throw versionConflictError()
  }
  const isCloudBacked = targetFull.cloudDefinitionRevision !== undefined
  const targetDeviceRole = targetDeviceOnly.roles.find(row => row.id === step.roleId)
  const targetFullRole = targetFull.roles.find(row => row.id === step.roleId)
  if (!targetDeviceRole || targetDeviceRole.migrationSource !== step.migrationSource) {
    throw versionConflictError()
  }

  // Already moved further (e.g. cloud-1 -> cloud-2) after activation and cloud sync completed.
  if (!sameDevice(targetDeviceRole.executionDeviceId, step.targetDeviceId, devices)) {
    if (
      isCloudBacked &&
      (!targetFullRole ||
        !sameDevice(targetFullRole.executionDeviceId, targetDeviceRole.executionDeviceId, devices))
    ) {
      throw versionConflictError()
    }
    recovery.movedRoles.set(step.roleId, targetFullRole ?? targetDeviceRole)
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSourceVersion)
    if (recovery.expectedDeviceVersions.has(step.targetDeviceId)) {
      recovery.expectedDeviceVersions.set(step.targetDeviceId, targetDeviceOnly.version)
    }
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }

  const prevRole = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
  const hasUntransferredConnection = Boolean(
    !step.role.enabled &&
    targetDeviceRole.connections?.some(
      connection =>
        connection.boundary !== undefined ||
        Boolean(
          connection.subscriptionId &&
          connection.generation &&
          connection.transport !== 'cli' &&
          !connection.resumePending &&
          ((isCloudBacked &&
            (!targetFullRole ||
              !sameDevice(targetFullRole.executionDeviceId, step.targetDeviceId, devices))) ||
            (!isCloudBacked && targetDeviceOnly.version === step.targetVersion + 1))
        )
    )
  )
  if (
    !hasUntransferredConnection &&
    matchesExpectedTargetRole(
      targetDeviceRole,
      step,
      'activated',
      isCloudBacked,
      devices,
      targetFullRole,
      prevRole
    )
  ) {
    const syncedRole = await reconcileRoleCloudSync(
      api,
      userId,
      step.targetDeviceId,
      targetFull,
      prevRole,
      step.role,
      step.hadPreviousOnSource,
      devices
    )
    recovery.movedRoles.set(step.roleId, syncedRole ?? targetFullRole ?? targetDeviceRole)
    recovery.expectedDeviceVersions.set(step.sourceDeviceId, observedSourceVersion)
    if (recovery.expectedDeviceVersions.has(step.targetDeviceId)) {
      recovery.expectedDeviceVersions.set(step.targetDeviceId, targetDeviceOnly.version)
    }
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }

  if (
    !targetDeviceRole.enabled &&
    matchesExpectedTargetRole(targetDeviceRole, step, 'staged', isCloudBacked, devices)
  ) {
    let activatingRole: StandInRole = { ...targetDeviceRole, enabled: step.role.enabled }
    let nonDeviceCloudChanged = false
    let portableChanged = Boolean(step.definitionChange?.settingsChanged)
    if (isCloudBacked) {
      if (step.hadPreviousOnSource) {
        if (!targetFullRole || !prevRole) throw versionConflictError()
        const plan = planRoleCloudMerge(targetFullRole, step.role, prevRole, devices)
        activatingRole = {
          ...targetDeviceRole,
          name: plan.merged.name,
          prompt: plan.merged.prompt,
          enabled: step.role.enabled,
          preferences: plan.merged.preferences,
          goalMode: plan.merged.goalMode,
          channelTaskPolicy: plan.merged.channelTaskPolicy,
          ...(targetDeviceRole.collaboration
            ? {
                collaboration: {
                  ...targetDeviceRole.collaboration,
                  policy: plan.merged.collaboration?.policy,
                },
              }
            : plan.merged.collaboration
              ? { collaboration: plan.merged.collaboration }
              : {}),
          calendar: plan.merged.calendar,
        }
        nonDeviceCloudChanged = plan.nonDeviceCloudChanged
        portableChanged = plan.portableChanged
      } else if (
        targetFullRole &&
        (!cloudRoleFieldsMatch(
          { ...targetFullRole, taskPermissions: step.role.taskPermissions },
          step.role,
          devices
        ) ||
          (targetFullRole.taskPermissions !== undefined &&
            !dequal(targetFullRole.taskPermissions, step.role.taskPermissions)))
      ) {
        throw versionConflictError()
      }
    }
    const activateChange = buildActivationDefinitionChange(
      step,
      nonDeviceCloudChanged,
      portableChanged
    )
    const connections = targetDeviceRole.connections?.map(transferredConnection)
    const activated = await api.personalSave(
      userId,
      {
        ...targetDeviceOnly,
        cloudDefinitionRevision: targetFull.cloudDefinitionRevision,
        roles: targetDeviceOnly.roles.map(row =>
          row.id === step.roleId
            ? {
                ...activatingRole,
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
      if (observedFull.version !== observedSource.version) throw versionConflictError()
      const prevRole = step.sourceSnapshot.roles.find(row => row.id === step.roleId)
      const movedRole =
        (await reconcileRoleCloudSync(
          api,
          userId,
          step.sourceDeviceId,
          observedFull,
          prevRole,
          step.role,
          step.hadPreviousOnSource,
          devices
        )) ??
        observedFull.roles.find(row => row.id === step.roleId) ??
        step.role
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

  const observedDevice = await api.personalGet(userId, step.deviceId, { deviceSettingsOnly: true })
  if (observedDevice.version === step.sourceVersion) {
    recovery.inFlight = undefined
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
    return
  }
  if (
    observedDevice.version !== step.sourceVersion + 1 ||
    !matchesPostSaveLocalSettings(observedDevice, step)
  ) {
    throw versionConflictError()
  }
  const observedFull = await api.personalGet(userId, step.deviceId)
  if (observedFull.version !== observedDevice.version) {
    throw versionConflictError()
  }
  await reconcileLocalStepCloudSync(api, userId, observedFull, observedDevice, step)
  if (step.kind === 'local_primary') recovery.appliedPrimary = true
  else if (step.kind === 'local_role') recovery.appliedLocalRoleIds.add(step.roleId)
  else recovery.removedLocalRoleIds.add(step.roleId)
  recovery.expectedDeviceVersions.set(step.deviceId, observedDevice.version)
  recovery.inFlight = undefined
  await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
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
