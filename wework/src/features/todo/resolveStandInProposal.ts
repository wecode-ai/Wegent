import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import type {
  StandInExecutorApi,
  StandInProposal,
  StandInProposalInFlightStep,
} from '@/api/standIn'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'
import { saveStandInRoleDevice } from './saveStandInRoleDevice'
import { checkTargetConnectionProviders } from './standInConnectionTransfer'
import {
  assertExpectedVersion,
  canResumeStandInProposal,
  hasPortableSettingsChange,
  hasProposalIdentityChanges,
  hasUnrevertedTransferWork,
  hydrateRecovery,
  mergeThreeWayLocalIdentity,
  mergeThreeWayMovedRole,
  partialTransferDiscardRequiredError,
  sameDevice,
  serializeRecovery,
  stripDeviceSpecificFields,
  stripWriterIdentity,
  versionConflictError,
  type ActiveTransferRecovery,
} from './standInProposalMerge'
import {
  clearUncommittedLocalInFlight,
  persistInFlightIntent,
  persistRecoveryCheckpoint,
  reconcileFailedMoveRole,
  reconcileInFlightStep,
  type RecoveryLifecycleState,
} from './standInProposalRecovery'

export { canResumeStandInProposal, hasUnrevertedTransferWork }

export interface StandInProposalResolution {
  saved: PersonalStandInSettings
  movedRoles: Array<{ id: string; targetDeviceId: string; role: StandInRole }>
  targetPrimaryDeviceId?: string
}

interface CrossDeviceRolePlan {
  proposed: StandInRole
  previous?: StandInRole
}

interface ResolvedMoveOrigin {
  sourceDevice: string
  source: PersonalStandInSettings
  previous?: StandInRole
  role: StandInRole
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

function assertTransferDeviceAvailable(
  devices: readonly DeviceInfo[] | undefined,
  deviceId: string
) {
  if (!devices) return
  const target = findWorkbenchDevice([...devices], deviceId)
  if (!target) return
  if (target.status === 'offline') {
    throw Object.assign(new Error('Device offline'), { code: 'device_offline' })
  }
  // Remote App registrations only allow read/session Stand-in RPCs under
  // runtime_rpc_policy and cannot persist cross-device Stand-in transfers.
  if (target.device_type === 'app') {
    throw Object.assign(
      new Error('Remote desktop apps cannot persist cross-device Stand-in transfers'),
      { code: 'remote_control_disabled' }
    )
  }
}

async function resolveMoveOrigin(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  currentLocal: PersonalStandInSettings,
  plan: CrossDeviceRolePlan,
  expectedDeviceVersions: Map<string, number>,
  devices?: readonly DeviceInfo[]
): Promise<ResolvedMoveOrigin> {
  const localPrevious = currentLocal.roles.find(row => row.id === plan.proposed.id)
  if (plan.previous && !localPrevious) throw versionConflictError()
  if (!plan.previous && localPrevious) throw versionConflictError()

  if (localPrevious && !sameDevice(localPrevious.executionDeviceId, deviceId, devices)) {
    const remoteDevice = localPrevious.executionDeviceId
    assertTransferDeviceAvailable(devices, remoteDevice)
    if (
      plan.previous &&
      !sameDevice(remoteDevice, plan.previous.executionDeviceId, devices) &&
      !sameDevice(remoteDevice, plan.proposed.executionDeviceId, devices)
    ) {
      throw versionConflictError()
    }
    // Never swallow a failed remote read and fall back to a stale redirect stub.
    const remoteSource = await api.personalGet(userId, remoteDevice)
    if (expectedDeviceVersions.has(remoteDevice)) {
      assertExpectedVersion(remoteSource.version, expectedDeviceVersions.get(remoteDevice))
    } else {
      expectedDeviceVersions.set(remoteDevice, remoteSource.version)
    }
    const remoteRole = remoteSource.roles.find(row => row.id === plan.proposed.id)
    if (!remoteRole) throw versionConflictError()
    return {
      sourceDevice: remoteDevice,
      source: remoteSource,
      previous: remoteRole,
      role: mergeThreeWayMovedRole(remoteRole, plan.proposed, plan.previous, devices),
    }
  }

  if (localPrevious) {
    return {
      sourceDevice: deviceId,
      source: currentLocal,
      previous: localPrevious,
      role: mergeThreeWayMovedRole(localPrevious, plan.proposed, plan.previous, devices),
    }
  }

  const role = stripDeviceSpecificFields({ ...plan.proposed })
  const resolvedRole: StandInRole = !role.migrationSource
    ? { ...role, taskPermissions: { permissionMode: 'full-access' } }
    : role
  return {
    sourceDevice: deviceId,
    source: currentLocal,
    previous: undefined,
    role: resolvedRole,
  }
}

function validateRemainingLocalConflicts(
  baseline: PersonalStandInSettings,
  proposed: PersonalStandInSettings,
  liveLocal: PersonalStandInSettings,
  movedIds: ReadonlySet<string>,
  recovery?: Pick<
    ActiveTransferRecovery,
    'appliedPrimary' | 'appliedLocalRoleIds' | 'removedLocalRoleIds'
  >
): void {
  const baselineById = new Map(baseline.roles.map(role => [role.id, role]))
  const proposedIds = new Set(proposed.roles.map(role => role.id))
  const liveById = new Map(liveLocal.roles.map(role => [role.id, role]))
  if (
    !recovery?.appliedPrimary &&
    proposed.primary &&
    hasProposalIdentityChanges(baseline.primary, proposed.primary)
  ) {
    mergeThreeWayLocalIdentity(liveLocal.primary, proposed.primary, baseline.primary)
  }
  for (const role of proposed.roles) {
    if (movedIds.has(role.id) || recovery?.appliedLocalRoleIds.has(role.id)) continue
    const baseRole = baselineById.get(role.id)
    if (!hasProposalIdentityChanges(baseRole, role)) continue
    mergeThreeWayLocalIdentity(liveById.get(role.id), role, baseRole)
  }
  for (const baseRole of baseline.roles) {
    if (recovery?.removedLocalRoleIds.has(baseRole.id) || proposedIds.has(baseRole.id)) {
      continue
    }
    const liveRole = liveById.get(baseRole.id)
    if (
      liveRole &&
      !dequal(
        stripWriterIdentity(liveRole, { ignoreTaskPermissions: true }),
        stripWriterIdentity(baseRole, { ignoreTaskPermissions: true })
      )
    ) {
      throw versionConflictError()
    }
  }
}

async function preflightCrossDeviceTransfers(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  currentLocal: PersonalStandInSettings,
  baseline: PersonalStandInSettings,
  proposed: PersonalStandInSettings,
  allCrossDeviceRoles: readonly CrossDeviceRolePlan[],
  pendingRoles: readonly CrossDeviceRolePlan[],
  targetPrimaryDeviceId: string | undefined,
  primaryBound: boolean,
  expectedDeviceVersions: Map<string, number>,
  devices: readonly DeviceInfo[] | undefined,
  onBindPrimaryDevice: ((targetDeviceId: string) => Promise<void>) | undefined,
  recovery?: ActiveTransferRecovery
): Promise<void> {
  for (const plan of pendingRoles) {
    assertTransferDeviceAvailable(devices, plan.proposed.executionDeviceId)
  }
  if (targetPrimaryDeviceId && !primaryBound) {
    assertTransferDeviceAvailable(devices, targetPrimaryDeviceId)
    if (!onBindPrimaryDevice) {
      throw Object.assign(new Error('Primary execution device switching is unavailable'), {
        code: 'stand_in_unavailable',
      })
    }
    await api.personalGet(userId, targetPrimaryDeviceId, { deviceSettingsOnly: true })
  }
  const movedIds = new Set([
    ...allCrossDeviceRoles.map(plan => plan.proposed.id),
    ...(recovery ? recovery.movedRoles.keys() : []),
  ])
  validateRemainingLocalConflicts(baseline, proposed, currentLocal, movedIds, recovery)
  for (const plan of pendingRoles) {
    const origin = await resolveMoveOrigin(
      api,
      userId,
      deviceId,
      currentLocal,
      plan,
      expectedDeviceVersions,
      devices
    )
    await api.personalGet(userId, plan.proposed.executionDeviceId, { deviceSettingsOnly: true })
    await checkTargetConnectionProviders(
      api,
      plan.proposed.executionDeviceId,
      origin.role.connections
    )
  }
}

async function executeCrossDeviceRoleMoves(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  pendingRoles: readonly CrossDeviceRolePlan[],
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState,
  movedThisCall: Map<string, StandInRole>,
  devices?: readonly DeviceInfo[]
): Promise<void> {
  for (const plan of pendingRoles) {
    const latestLocal = await api.personalGet(userId, deviceId)
    assertExpectedVersion(latestLocal.version, recovery.expectedDeviceVersions.get(deviceId))
    const origin = await resolveMoveOrigin(
      api,
      userId,
      deviceId,
      latestLocal,
      plan,
      recovery.expectedDeviceVersions,
      devices
    )
    const [sourceDeviceSnapshot, targetDeviceSnapshot] = await Promise.all([
      api.personalGet(userId, origin.sourceDevice, { deviceSettingsOnly: true }),
      api.personalGet(userId, origin.role.executionDeviceId, { deviceSettingsOnly: true }),
    ])
    let sameBackendDevice = false
    if (targetDeviceSnapshot.executionDeviceId === origin.source.executionDeviceId) {
      const [sourceIdentity, targetIdentity] = await Promise.all([
        api.deviceIdentity(origin.sourceDevice),
        api.deviceIdentity(origin.role.executionDeviceId),
      ])
      sameBackendDevice = sourceIdentity.backendDeviceId === targetIdentity.backendDeviceId
    }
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
    const definitionChange: Parameters<StandInExecutorApi['personalSave']>[4] = {
      ...(copyTeam ? { copyTeam: true, copyTeamPrompt: true } : {}),
      ...(origin.previous && hasPortableSettingsChange(origin.previous, origin.role)
        ? { settingsChanged: true }
        : {}),
      kind: origin.previous ? 'update' : 'create',
      roleId: origin.role.id,
    }
    const migrationSource =
      origin.role.migrationSource ?? JSON.stringify([origin.sourceDevice, userId, origin.role.id])
    const step: Extract<StandInProposalInFlightStep, { kind: 'move_role' }> = {
      kind: 'move_role',
      roleId: origin.role.id,
      sourceDeviceId: origin.sourceDevice,
      sourceVersion: origin.source.version,
      sourceSnapshot: structuredClone(origin.source),
      sourceDeviceSnapshot: structuredClone(sourceDeviceSnapshot),
      targetDeviceId: origin.role.executionDeviceId,
      targetVersion: targetDeviceSnapshot.version,
      migrationSource,
      hadPreviousOnSource: Boolean(origin.previous),
      sameBackendDevice,
      role: structuredClone(origin.role),
      definitionChange,
    }
    await persistInFlightIntent(
      api,
      userId,
      deviceId,
      proposalId,
      leaseId,
      recovery,
      lifecycle,
      step
    )
    let moved: StandInRole
    try {
      moved = await saveStandInRoleDevice(api, {
        userId,
        sourceDevice: origin.sourceDevice,
        source: origin.source,
        draft,
        role: origin.role,
        definitionChange,
      })
    } catch (cause) {
      await reconcileFailedMoveRole(
        api,
        userId,
        deviceId,
        proposalId,
        leaseId,
        step,
        recovery,
        lifecycle,
        cause
      )
      throw cause
    }
    recovery.movedRoles.set(moved.id, moved)
    movedThisCall.set(moved.id, moved)
    recovery.expectedDeviceVersions.set(origin.sourceDevice, origin.source.version + 1)
    if (
      !sameBackendDevice &&
      moved.executionDeviceId !== origin.sourceDevice &&
      recovery.expectedDeviceVersions.has(moved.executionDeviceId)
    ) {
      recovery.expectedDeviceVersions.set(moved.executionDeviceId, targetDeviceSnapshot.version + 2)
    }
    recovery.inFlight = undefined
    lifecycle.hasDurableRecovery = true
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
}

async function applyRemainingLocalChanges(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  baseline: PersonalStandInSettings,
  proposed: PersonalStandInSettings,
  recovery: ActiveTransferRecovery,
  lifecycle: RecoveryLifecycleState
): Promise<void> {
  const before = baseline
  const beforeById = new Map(before.roles.map(role => [role.id, role]))
  const proposedIds = new Set(proposed.roles.map(role => role.id))
  const movedIds = new Set(recovery.movedRoles.keys())
  const primaryChanged =
    !recovery.appliedPrimary &&
    Boolean(proposed.primary) &&
    hasProposalIdentityChanges(before.primary, proposed.primary)
  const removedIds = before.roles
    .filter(role => !recovery.removedLocalRoleIds.has(role.id) && !proposedIds.has(role.id))
    .map(role => role.id)
  const localChanged = proposed.roles.filter(role => {
    if (movedIds.has(role.id) || recovery.appliedLocalRoleIds.has(role.id)) return false
    return hasProposalIdentityChanges(beforeById.get(role.id), role)
  })
  if (!primaryChanged && !removedIds.length && !localChanged.length) return

  let latest = await api.personalGet(userId, deviceId)
  assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
  if (primaryChanged && proposed.primary) {
    const mergedPrimary = mergeThreeWayLocalIdentity(
      latest.primary,
      proposed.primary,
      before.primary
    )
    const deviceSnapshot = await api.personalGet(userId, deviceId, { deviceSettingsOnly: true })
    await persistInFlightIntent(api, userId, deviceId, proposalId, leaseId, recovery, lifecycle, {
      kind: 'local_primary',
      deviceId,
      sourceVersion: latest.version,
      sourceSnapshot: structuredClone(latest),
      sourceDeviceSnapshot: structuredClone(deviceSnapshot),
      primary: structuredClone(mergedPrimary),
    })
    try {
      latest = await api.personalSave(
        userId,
        { ...latest, primary: mergedPrimary },
        deviceId,
        undefined,
        {
          kind: 'update',
          roleId: '@primary',
          ...(hasPortableSettingsChange(latest.primary, mergedPrimary)
            ? { settingsChanged: true }
            : {}),
        }
      )
    } catch (cause) {
      await clearUncommittedLocalInFlight(
        api,
        userId,
        deviceId,
        proposalId,
        leaseId,
        deviceSnapshot.version,
        recovery
      )
      throw cause
    }
    recovery.appliedPrimary = true
    recovery.expectedDeviceVersions.set(deviceId, latest.version)
    recovery.inFlight = undefined
    lifecycle.hasDurableRecovery = true
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
  for (const role of localChanged) {
    assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
    const baseRole = beforeById.get(role.id)
    const liveRole = latest.roles.find(row => row.id === role.id)
    const exists = Boolean(liveRole)
    const mergedRole = mergeThreeWayLocalIdentity(liveRole, role, baseRole)
    const nextRole: StandInRole =
      !exists && !mergedRole.migrationSource && !mergedRole.taskPermissions
        ? { ...mergedRole, taskPermissions: { permissionMode: 'full-access' } }
        : mergedRole
    const deviceSnapshot = await api.personalGet(userId, deviceId, { deviceSettingsOnly: true })
    await persistInFlightIntent(api, userId, deviceId, proposalId, leaseId, recovery, lifecycle, {
      kind: 'local_role',
      deviceId,
      sourceVersion: latest.version,
      sourceSnapshot: structuredClone(latest),
      sourceDeviceSnapshot: structuredClone(deviceSnapshot),
      roleId: role.id,
      role: structuredClone(nextRole),
      hadPrevious: exists,
    })
    try {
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
        {
          kind: exists ? 'update' : 'create',
          roleId: role.id,
          ...(exists && hasPortableSettingsChange(liveRole, nextRole)
            ? { settingsChanged: true }
            : {}),
        }
      )
    } catch (cause) {
      await clearUncommittedLocalInFlight(
        api,
        userId,
        deviceId,
        proposalId,
        leaseId,
        deviceSnapshot.version,
        recovery
      )
      throw cause
    }
    recovery.appliedLocalRoleIds.add(role.id)
    recovery.expectedDeviceVersions.set(deviceId, latest.version)
    recovery.inFlight = undefined
    lifecycle.hasDurableRecovery = true
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
  for (const id of removedIds) {
    assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
    const liveRole = latest.roles.find(row => row.id === id)
    if (liveRole) {
      const baseRole = beforeById.get(id)
      if (
        baseRole &&
        !dequal(
          stripWriterIdentity(liveRole, { ignoreTaskPermissions: true }),
          stripWriterIdentity(baseRole, { ignoreTaskPermissions: true })
        )
      ) {
        throw versionConflictError()
      }
      const deviceSnapshot = await api.personalGet(userId, deviceId, { deviceSettingsOnly: true })
      await persistInFlightIntent(api, userId, deviceId, proposalId, leaseId, recovery, lifecycle, {
        kind: 'remove_local_role',
        deviceId,
        sourceVersion: latest.version,
        sourceSnapshot: structuredClone(latest),
        sourceDeviceSnapshot: structuredClone(deviceSnapshot),
        roleId: id,
      })
      try {
        latest = await api.personalSave(
          userId,
          { ...latest, roles: latest.roles.filter(row => row.id !== id) },
          deviceId,
          undefined,
          { kind: 'delete', roleId: id }
        )
      } catch (cause) {
        await clearUncommittedLocalInFlight(
          api,
          userId,
          deviceId,
          proposalId,
          leaseId,
          deviceSnapshot.version,
          recovery
        )
        throw cause
      }
      recovery.expectedDeviceVersions.set(deviceId, latest.version)
    }
    recovery.removedLocalRoleIds.add(id)
    recovery.inFlight = undefined
    lifecycle.hasDurableRecovery = true
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
}

async function resolveAuthoritativeMovedRole(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  settled: PersonalStandInSettings,
  roleId: string,
  justMoved: StandInRole | undefined,
  devices?: readonly DeviceInfo[]
): Promise<StandInRole | undefined> {
  const settledRole = settled.roles.find(row => row.id === roleId)
  const settledRoute = settled.delegationRoutes?.find(row => row.id === roleId)
  if (justMoved) {
    if (
      settledRole &&
      !sameDevice(settledRole.executionDeviceId, justMoved.executionDeviceId, devices)
    ) {
      return settledRole
    }
    return settledRole ?? justMoved
  }
  let current: string | undefined =
    settledRole?.executionDeviceId ?? settledRoute?.executionDeviceId
  if (!current) return undefined
  let authoritative: StandInRole | undefined = settledRole
  const visited = new Set<string>()
  for (let hop = 0; hop < 4 && current && !visited.has(current); hop += 1) {
    visited.add(current)
    if (sameDevice(current, deviceId, devices)) return settledRole
    const remoteProfile: PersonalStandInSettings | null = await api
      .personalGet(userId, current)
      .catch(() => null)
    if (!remoteProfile) return authoritative
    const remoteRole: StandInRole | undefined = remoteProfile.roles.find(row => row.id === roleId)
    if (!remoteRole) return undefined
    authoritative = remoteRole
    if (sameDevice(remoteRole.executionDeviceId, current, devices)) return remoteRole
    current = remoteRole.executionDeviceId
  }
  return authoritative
}

async function buildAuthoritativeResolution(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  settled: PersonalStandInSettings,
  recovery: ActiveTransferRecovery,
  movedThisCall: ReadonlyMap<string, StandInRole>,
  targetPrimaryDeviceId: string | undefined,
  skippedPrimaryBind: boolean,
  currentPrimaryDeviceId: string | undefined,
  devices?: readonly DeviceInfo[]
): Promise<StandInProposalResolution> {
  const movedRoles: StandInProposalResolution['movedRoles'] = []
  const resolvedById = new Map<string, StandInRole>()
  for (const id of recovery.movedRoles.keys()) {
    const authoritative = await resolveAuthoritativeMovedRole(
      api,
      userId,
      deviceId,
      settled,
      id,
      movedThisCall.get(id),
      devices
    )
    if (!authoritative) continue
    resolvedById.set(id, authoritative)
    movedRoles.push({
      id,
      targetDeviceId: authoritative.executionDeviceId,
      role: authoritative,
    })
  }
  const appliedRoles = settled.roles.map(role => {
    const authoritative = resolvedById.get(role.id)
    if (!authoritative) return role
    return sameDevice(role.executionDeviceId, authoritative.executionDeviceId, devices)
      ? role
      : authoritative
  })
  const appliedIds = new Set(appliedRoles.map(row => row.id))
  for (const [id, authoritative] of resolvedById) {
    if (!appliedIds.has(id)) appliedRoles.push(authoritative)
  }
  const authoritativePrimaryTarget =
    targetPrimaryDeviceId &&
    skippedPrimaryBind &&
    currentPrimaryDeviceId &&
    !sameDevice(currentPrimaryDeviceId, targetPrimaryDeviceId, devices)
      ? currentPrimaryDeviceId
      : targetPrimaryDeviceId
  return {
    saved: { ...settled, roles: appliedRoles },
    movedRoles,
    targetPrimaryDeviceId: authoritativePrimaryTarget,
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
  discardPartialTransfer,
  currentPrimaryDeviceId,
}: {
  api: StandInExecutorApi
  userId: number
  deviceId: string
  proposal: StandInProposal
  accept: boolean
  devices?: readonly DeviceInfo[]
  onBindPrimaryDevice?: (targetDeviceId: string) => Promise<void>
  discardPartialTransfer?: boolean
  currentPrimaryDeviceId?: string
}): Promise<StandInProposalResolution> {
  if (!accept || proposal.id.startsWith('ghost:')) {
    if (!accept && !proposal.id.startsWith('ghost:')) {
      if (hasUnrevertedTransferWork(proposal.transferRecovery) && !discardPartialTransfer) {
        throw partialTransferDiscardRequiredError()
      }
    }
    const saved = await api.resolveProposal(
      userId,
      deviceId,
      proposal.id,
      accept,
      undefined,
      !accept && discardPartialTransfer ? { discardPartialTransfer: true } : undefined
    )
    return { saved, movedRoles: [] }
  }
  const before = await api.personalGet(userId, deviceId)
  const initialRecovery = proposal.transferRecovery
    ? hydrateRecovery(proposal.transferRecovery)
    : undefined
  if (
    !initialRecovery &&
    !proposal.baseSettings &&
    proposal.settings.cloudDefinitionRevision !== undefined &&
    before.cloudDefinitionRevision !== undefined &&
    proposal.settings.cloudDefinitionRevision !== before.cloudDefinitionRevision
  ) {
    throw versionConflictError()
  }
  const initialBaseline = proposal.baseSettings ?? initialRecovery?.originalBefore ?? before
  const targetPrimaryDeviceId =
    proposal.targetPrimaryDeviceId && !sameDevice(proposal.targetPrimaryDeviceId, deviceId, devices)
      ? proposal.targetPrimaryDeviceId
      : undefined
  const initialCrossDeviceRoles = findCrossDeviceRoles(
    initialBaseline,
    proposal.settings,
    deviceId,
    devices
  )
  if (!initialCrossDeviceRoles.length && !targetPrimaryDeviceId && !initialRecovery) {
    if (
      proposal.baseSettings &&
      proposal.baseSettings.cloudDefinitionRevision !== undefined &&
      before.cloudDefinitionRevision !== undefined &&
      proposal.baseSettings.cloudDefinitionRevision !== before.cloudDefinitionRevision
    ) {
      validateRemainingLocalConflicts(initialBaseline, proposal.settings, before, new Set())
    }
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, true)
    return { saved, movedRoles: [] }
  }

  const hasInitialInFlight = Boolean(initialRecovery?.inFlight)
  if (hasInitialInFlight) {
    if (!canResumeStandInProposal(proposal, deviceId, before.version)) {
      throw versionConflictError()
    }
  } else {
    const initialExpectedLocalVersion = initialRecovery
      ? initialRecovery.expectedDeviceVersions.get(deviceId)
      : proposal.settings.version
    assertExpectedVersion(before.version, initialExpectedLocalVersion)
  }

  const preflightVersions = new Map(
    initialRecovery ? initialRecovery.expectedDeviceVersions : [[deviceId, before.version]]
  )
  const initialPendingRoles = initialCrossDeviceRoles.filter(
    plan => !initialRecovery?.movedRoles.has(plan.proposed.id)
  )
  if (hasInitialInFlight) {
    for (const plan of initialPendingRoles) {
      assertTransferDeviceAvailable(devices, plan.proposed.executionDeviceId)
    }
    if (targetPrimaryDeviceId && !initialRecovery?.primaryBound) {
      assertTransferDeviceAvailable(devices, targetPrimaryDeviceId)
      if (!onBindPrimaryDevice) {
        throw Object.assign(new Error('Primary execution device switching is unavailable'), {
          code: 'stand_in_unavailable',
        })
      }
    }
  } else {
    await preflightCrossDeviceTransfers(
      api,
      userId,
      deviceId,
      before,
      initialBaseline,
      proposal.settings,
      initialCrossDeviceRoles,
      initialPendingRoles,
      targetPrimaryDeviceId,
      Boolean(initialRecovery?.primaryBound),
      preflightVersions,
      devices,
      onBindPrimaryDevice,
      initialRecovery
    )
  }

  const leaseId = crypto.randomUUID()
  const claimed = await api.proposalTransfer(userId, deviceId, proposal.id, 'claim', leaseId)
  const lifecycle: RecoveryLifecycleState = {
    hasDurableRecovery: Boolean(claimed.transferRecovery),
    wroteInFlightThisAttempt: false,
    hasCompensatedBump: Boolean(
      claimed.transferRecovery && !hasUnrevertedTransferWork(claimed.transferRecovery)
    ),
  }
  const recovery: ActiveTransferRecovery = claimed.transferRecovery
    ? hydrateRecovery(claimed.transferRecovery)
    : {
        originalBefore: structuredClone(initialBaseline),
        expectedDeviceVersions: new Map(preflightVersions),
        movedRoles: new Map(),
        appliedPrimary: false,
        appliedLocalRoleIds: new Set(),
        removedLocalRoleIds: new Set(),
        primaryBound: false,
      }
  if (!recovery.expectedDeviceVersions.has(deviceId)) {
    recovery.expectedDeviceVersions.set(deviceId, proposal.settings.version)
  }
  const skippedPrimaryBind = recovery.primaryBound
  const movedThisCall = new Map<string, StandInRole>()

  let settledOk = false
  try {
    const hadClaimedInFlight = Boolean(recovery.inFlight)
    if (recovery.inFlight) {
      await reconcileInFlightStep(
        api,
        userId,
        deviceId,
        proposal.id,
        leaseId,
        recovery,
        lifecycle,
        devices,
        currentPrimaryDeviceId
      )
    }
    const proposalBaseline = proposal.baseSettings ?? recovery.originalBefore
    const crossDeviceRoles = findCrossDeviceRoles(
      proposalBaseline,
      proposal.settings,
      deviceId,
      devices
    )
    const pendingRoles = crossDeviceRoles.filter(plan => !recovery.movedRoles.has(plan.proposed.id))
    const postClaimLocal = await api.personalGet(userId, deviceId)
    assertExpectedVersion(postClaimLocal.version, recovery.expectedDeviceVersions.get(deviceId))
    if (hasInitialInFlight || hadClaimedInFlight) {
      await preflightCrossDeviceTransfers(
        api,
        userId,
        deviceId,
        postClaimLocal,
        proposalBaseline,
        proposal.settings,
        crossDeviceRoles,
        pendingRoles,
        targetPrimaryDeviceId,
        recovery.primaryBound,
        recovery.expectedDeviceVersions,
        devices,
        onBindPrimaryDevice,
        recovery
      )
    }

    await executeCrossDeviceRoleMoves(
      api,
      userId,
      deviceId,
      proposal.id,
      leaseId,
      pendingRoles,
      recovery,
      lifecycle,
      movedThisCall,
      devices
    )
    await applyRemainingLocalChanges(
      api,
      userId,
      deviceId,
      proposal.id,
      leaseId,
      proposalBaseline,
      proposal.settings,
      recovery,
      lifecycle
    )
    if (targetPrimaryDeviceId && !recovery.primaryBound && onBindPrimaryDevice) {
      const latestLocal = await api.personalGet(userId, deviceId)
      assertExpectedVersion(latestLocal.version, recovery.expectedDeviceVersions.get(deviceId))
      await persistInFlightIntent(
        api,
        userId,
        deviceId,
        proposal.id,
        leaseId,
        recovery,
        lifecycle,
        {
          kind: 'bind_primary',
          sourceDeviceId: deviceId,
          targetDeviceId: targetPrimaryDeviceId,
          cloudDefinitionRevision: latestLocal.cloudDefinitionRevision,
        }
      )
      await onBindPrimaryDevice(targetPrimaryDeviceId)
      recovery.primaryBound = true
      recovery.inFlight = undefined
      lifecycle.hasDurableRecovery = true
      await persistRecoveryCheckpoint(api, userId, deviceId, proposal.id, leaseId, recovery)
    }
    const settled = await api.resolveProposal(userId, deviceId, proposal.id, true, undefined, {
      skipSettingsSave: true,
      leaseId,
    })
    settledOk = true

    return buildAuthoritativeResolution(
      api,
      userId,
      deviceId,
      settled,
      recovery,
      movedThisCall,
      targetPrimaryDeviceId,
      skippedPrimaryBind,
      currentPrimaryDeviceId,
      devices
    )
  } finally {
    if (!settledOk) {
      const keepRecovery = hasUnrevertedTransferWork(recovery) || lifecycle.hasCompensatedBump
      const releasePayload = keepRecovery
        ? serializeRecovery(recovery)
        : lifecycle.wroteInFlightThisAttempt
          ? null
          : undefined
      await api
        .proposalTransfer(userId, deviceId, proposal.id, 'release', leaseId, releasePayload)
        .catch(() => {})
    }
  }
}
