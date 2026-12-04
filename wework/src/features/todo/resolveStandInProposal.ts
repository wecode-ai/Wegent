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

interface ResolvedMoveOrigin {
  sourceDevice: string
  source: PersonalStandInSettings
  previous?: StandInRole
  role: StandInRole
}

interface ProposalRecoveryCheckpoint {
  proposalId: string
  userId: number
  localDeviceId: string
  canonicalDeviceId: string
  originalBefore: PersonalStandInSettings
  expectedDeviceVersions: Map<string, number>
  movedRoles: Map<string, StandInRole>
  appliedPrimary: boolean
  appliedLocalRoleIds: Set<string>
  removedLocalRoleIds: Set<string>
  primaryBound: boolean
}

const DEVICE_BOUND_ROLE_FIELDS = [
  'model',
  'modelOptions',
  'workspace',
  'taskPermissions',
  'routineIssueDelegationRoles',
] as const

const REMOTE_PRESERVED_ROLE_FIELDS = new Set<string>([
  'id',
  'version',
  'teamRef',
  'migrationSource',
  'previousExecutionDevices',
  'selfLearningEnabled',
  'selfLearningModel',
  'reviewModel',
  ...DEVICE_BOUND_ROLE_FIELDS,
])

const MAX_RECOVERY_CHECKPOINTS = 64
const recoveryCheckpoints = new Map<string, ProposalRecoveryCheckpoint>()

function checkpointKey(userId: number, canonicalDeviceId: string, proposalId: string): string {
  return JSON.stringify([userId, canonicalDeviceId, proposalId])
}

function saveRecoveryCheckpoint(key: string, checkpoint: ProposalRecoveryCheckpoint): void {
  if (recoveryCheckpoints.has(key)) recoveryCheckpoints.delete(key)
  recoveryCheckpoints.set(key, checkpoint)
  if (recoveryCheckpoints.size > MAX_RECOVERY_CHECKPOINTS) {
    const oldest = recoveryCheckpoints.keys().next().value
    if (oldest !== undefined) recoveryCheckpoints.delete(oldest)
  }
}

function clearProposalCheckpoints(userId: number, proposalId: string): void {
  for (const [key, entry] of recoveryCheckpoints.entries()) {
    if (entry.userId === userId && entry.proposalId === proposalId) {
      recoveryCheckpoints.delete(key)
    }
  }
}

function hasCommittedWork(checkpoint: ProposalRecoveryCheckpoint): boolean {
  return (
    checkpoint.movedRoles.size > 0 ||
    checkpoint.appliedPrimary ||
    checkpoint.appliedLocalRoleIds.size > 0 ||
    checkpoint.removedLocalRoleIds.size > 0 ||
    checkpoint.primaryBound
  )
}

/** Whether a partially applied proposal can safely resume from the current device version. */
export function canResumeStandInProposal(
  proposalId: string,
  userId: number,
  deviceId: string,
  currentVersion: number
): boolean {
  const checkpoint = recoveryCheckpoints.get(checkpointKey(userId, deviceId, proposalId))
  if (!checkpoint || !hasCommittedWork(checkpoint)) return false
  return checkpoint.expectedDeviceVersions.get(checkpoint.localDeviceId) === currentVersion
}

function versionConflictError(): Error & { code: 'version_conflict' } {
  return Object.assign(new Error('The source profile changed'), {
    code: 'version_conflict' as const,
  })
}

function assertExpectedVersion(actual: number, expected: number | undefined): void {
  if (expected !== undefined && actual !== expected) {
    throw versionConflictError()
  }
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
  delete next.routineIssueDelegationRoles
  return next
}

function stripProfileMetadata(settings: PersonalStandInSettings): Record<string, unknown> {
  return { ...settings, version: undefined, cloudDefinitionRevision: undefined }
}

function mergeRemoteRole(
  remoteRole: StandInRole,
  proposed: StandInRole,
  previous?: StandInRole
): StandInRole {
  const merged: Record<string, unknown> = { ...remoteRole }
  const proposedRecord = proposed as unknown as Record<string, unknown>
  const previousRecord = previous as unknown as Record<string, unknown> | undefined
  const keys = new Set([
    ...Object.keys(proposedRecord),
    ...(previousRecord ? Object.keys(previousRecord) : []),
  ])
  for (const key of keys) {
    if (REMOTE_PRESERVED_ROLE_FIELDS.has(key)) continue
    if (previousRecord && dequal(proposedRecord[key], previousRecord[key])) continue
    const value = proposedRecord[key]
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  merged.executionDeviceId = proposed.executionDeviceId
  return stripDeviceSpecificFields(merged as unknown as StandInRole)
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
  currentLocal: PersonalStandInSettings,
  plan: CrossDeviceRolePlan,
  expectedDeviceVersions: Map<string, number>,
  devices?: readonly DeviceInfo[]
): Promise<ResolvedMoveOrigin> {
  const localPrevious = currentLocal.roles.find(row => row.id === plan.proposed.id)
  if (localPrevious && !sameDevice(localPrevious.executionDeviceId, deviceId, devices)) {
    const remoteDevice = localPrevious.executionDeviceId
    // Never swallow a failed remote read and fall back to a stale redirect stub.
    const remoteSource = await api.personalGet(userId, remoteDevice)
    if (expectedDeviceVersions.has(remoteDevice)) {
      assertExpectedVersion(remoteSource.version, expectedDeviceVersions.get(remoteDevice))
    } else {
      expectedDeviceVersions.set(remoteDevice, remoteSource.version)
    }
    const remoteRole = remoteSource.roles.find(row => row.id === plan.proposed.id)
    if (remoteRole) {
      return {
        sourceDevice: remoteDevice,
        source: remoteSource,
        previous: remoteRole,
        role: mergeRemoteRole(remoteRole, plan.proposed, plan.previous),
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
  return {
    sourceDevice: deviceId,
    source: currentLocal,
    previous: localPrevious,
    role: resolvedRole,
  }
}

async function preflightCrossDeviceTransfers(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  currentLocal: PersonalStandInSettings,
  pendingRoles: readonly CrossDeviceRolePlan[],
  targetPrimaryDeviceId: string | undefined,
  primaryBound: boolean,
  expectedDeviceVersions: Map<string, number>,
  devices: readonly DeviceInfo[] | undefined,
  onBindPrimaryDevice: ((targetDeviceId: string) => Promise<void>) | undefined
): Promise<void> {
  for (const plan of pendingRoles) {
    assertDeviceOnline(devices, plan.proposed.executionDeviceId)
  }
  if (targetPrimaryDeviceId && !primaryBound) {
    assertDeviceOnline(devices, targetPrimaryDeviceId)
    if (!onBindPrimaryDevice) {
      throw Object.assign(new Error('Primary execution device switching is unavailable'), {
        code: 'stand_in_unavailable',
      })
    }
    await api.personalGet(userId, targetPrimaryDeviceId, { deviceSettingsOnly: true })
  }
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

async function reconcileCompensatedSourceVersion(
  api: StandInExecutorApi,
  userId: number,
  origin: ResolvedMoveOrigin,
  checkpoint: ProposalRecoveryCheckpoint,
  key: string,
  cause: unknown
): Promise<void> {
  if (!hasCommittedWork(checkpoint)) return
  if ((cause as { code?: string } | null)?.code === 'stand_in_role_device_incomplete') return
  const observed = await api.personalGet(userId, origin.sourceDevice).catch(() => null)
  if (
    observed &&
    observed.version > origin.source.version &&
    dequal(stripProfileMetadata(observed), stripProfileMetadata(origin.source))
  ) {
    checkpoint.expectedDeviceVersions.set(origin.sourceDevice, observed.version)
    saveRecoveryCheckpoint(key, checkpoint)
  }
}

async function executeCrossDeviceRoleMoves(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  pendingRoles: readonly CrossDeviceRolePlan[],
  checkpoint: ProposalRecoveryCheckpoint,
  key: string,
  devices?: readonly DeviceInfo[]
): Promise<void> {
  for (const plan of pendingRoles) {
    const latestLocal = await api.personalGet(userId, deviceId)
    assertExpectedVersion(latestLocal.version, checkpoint.expectedDeviceVersions.get(deviceId))
    const origin = await resolveMoveOrigin(
      api,
      userId,
      deviceId,
      latestLocal,
      plan,
      checkpoint.expectedDeviceVersions,
      devices
    )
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
    let moved: StandInRole
    try {
      moved = await saveStandInRoleDevice(api, {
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
    } catch (cause) {
      await reconcileCompensatedSourceVersion(api, userId, origin, checkpoint, key, cause)
      throw cause
    }
    checkpoint.movedRoles.set(moved.id, moved)
    checkpoint.expectedDeviceVersions.set(origin.sourceDevice, origin.source.version + 1)
    if (
      moved.executionDeviceId !== origin.sourceDevice &&
      checkpoint.expectedDeviceVersions.has(moved.executionDeviceId)
    ) {
      checkpoint.expectedDeviceVersions.set(
        moved.executionDeviceId,
        checkpoint.expectedDeviceVersions.get(moved.executionDeviceId)! + 2
      )
    }
    saveRecoveryCheckpoint(key, checkpoint)
  }
}

async function applyRemainingLocalChanges(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposed: PersonalStandInSettings,
  checkpoint: ProposalRecoveryCheckpoint,
  key: string
): Promise<void> {
  const before = checkpoint.originalBefore
  const beforeById = new Map(before.roles.map(role => [role.id, role]))
  const movedIds = new Set(checkpoint.movedRoles.keys())
  const primaryChanged = !checkpoint.appliedPrimary && !dequal(before.primary, proposed.primary)
  const removedIds = before.roles
    .filter(
      role =>
        !checkpoint.removedLocalRoleIds.has(role.id) &&
        !proposed.roles.some(row => row.id === role.id)
    )
    .map(role => role.id)
  const localChanged = proposed.roles.filter(role => {
    if (movedIds.has(role.id) || checkpoint.appliedLocalRoleIds.has(role.id)) return false
    const previous = beforeById.get(role.id)
    return !dequal({ ...role, version: undefined }, { ...previous, version: undefined })
  })
  if (!primaryChanged && !removedIds.length && !localChanged.length) return

  let latest = await api.personalGet(userId, deviceId)
  assertExpectedVersion(latest.version, checkpoint.expectedDeviceVersions.get(deviceId))
  if (primaryChanged) {
    latest = await api.personalSave(
      userId,
      { ...latest, primary: proposed.primary },
      deviceId,
      undefined,
      { kind: 'update', roleId: '@primary' }
    )
    checkpoint.appliedPrimary = true
    checkpoint.expectedDeviceVersions.set(deviceId, latest.version)
    saveRecoveryCheckpoint(key, checkpoint)
  }
  for (const role of localChanged) {
    assertExpectedVersion(latest.version, checkpoint.expectedDeviceVersions.get(deviceId))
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
    checkpoint.appliedLocalRoleIds.add(role.id)
    checkpoint.expectedDeviceVersions.set(deviceId, latest.version)
    saveRecoveryCheckpoint(key, checkpoint)
  }
  for (const id of removedIds) {
    assertExpectedVersion(latest.version, checkpoint.expectedDeviceVersions.get(deviceId))
    if (latest.roles.some(row => row.id === id)) {
      latest = await api.personalSave(
        userId,
        { ...latest, roles: latest.roles.filter(row => row.id !== id) },
        deviceId,
        undefined,
        { kind: 'delete', roleId: id }
      )
      checkpoint.expectedDeviceVersions.set(deviceId, latest.version)
    }
    checkpoint.removedLocalRoleIds.add(id)
    saveRecoveryCheckpoint(key, checkpoint)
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
    clearProposalCheckpoints(userId, proposal.id)
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, accept)
    return { saved, movedRoles: [] }
  }
  const before = await api.personalGet(userId, deviceId)
  const key = checkpointKey(userId, before.executionDeviceId, proposal.id)
  const existingCheckpoint = recoveryCheckpoints.get(key)
  const baselineBefore = existingCheckpoint ? existingCheckpoint.originalBefore : before
  const targetPrimaryDeviceId =
    proposal.targetPrimaryDeviceId && !sameDevice(proposal.targetPrimaryDeviceId, deviceId, devices)
      ? proposal.targetPrimaryDeviceId
      : undefined
  const crossDeviceRoles = findCrossDeviceRoles(
    baselineBefore,
    proposal.settings,
    deviceId,
    devices
  )
  if (!crossDeviceRoles.length && !targetPrimaryDeviceId && !existingCheckpoint) {
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, true)
    return { saved, movedRoles: [] }
  }
  const expectedLocalVersion = existingCheckpoint
    ? existingCheckpoint.expectedDeviceVersions.get(deviceId)
    : proposal.settings.version
  assertExpectedVersion(before.version, expectedLocalVersion)

  const checkpoint: ProposalRecoveryCheckpoint = existingCheckpoint ?? {
    proposalId: proposal.id,
    userId,
    localDeviceId: deviceId,
    canonicalDeviceId: before.executionDeviceId,
    originalBefore: structuredClone(before),
    expectedDeviceVersions: new Map([[deviceId, before.version]]),
    movedRoles: new Map(),
    appliedPrimary: false,
    appliedLocalRoleIds: new Set(),
    removedLocalRoleIds: new Set(),
    primaryBound: false,
  }
  const pendingRoles = crossDeviceRoles.filter(plan => !checkpoint.movedRoles.has(plan.proposed.id))
  await preflightCrossDeviceTransfers(
    api,
    userId,
    deviceId,
    before,
    pendingRoles,
    targetPrimaryDeviceId,
    checkpoint.primaryBound,
    checkpoint.expectedDeviceVersions,
    devices,
    onBindPrimaryDevice
  )
  await executeCrossDeviceRoleMoves(api, userId, deviceId, pendingRoles, checkpoint, key, devices)
  await applyRemainingLocalChanges(api, userId, deviceId, proposal.settings, checkpoint, key)
  if (targetPrimaryDeviceId && !checkpoint.primaryBound && onBindPrimaryDevice) {
    const latestLocal = await api.personalGet(userId, deviceId)
    assertExpectedVersion(latestLocal.version, checkpoint.expectedDeviceVersions.get(deviceId))
    await onBindPrimaryDevice(targetPrimaryDeviceId)
    checkpoint.primaryBound = true
    saveRecoveryCheckpoint(key, checkpoint)
  }
  const settled = await api.resolveProposal(userId, deviceId, proposal.id, true, undefined, {
    skipSettingsSave: true,
  })
  recoveryCheckpoints.delete(key)

  const movedRoles = [...checkpoint.movedRoles.entries()].map(([id, role]) => ({
    id,
    targetDeviceId: role.executionDeviceId,
    role,
  }))
  const appliedRoles = settled.roles.map(role => checkpoint.movedRoles.get(role.id) ?? role)
  for (const [id, role] of checkpoint.movedRoles) {
    if (!appliedRoles.some(row => row.id === id)) appliedRoles.push(role)
  }
  return {
    saved: { ...settled, roles: appliedRoles },
    movedRoles,
    targetPrimaryDeviceId,
  }
}
