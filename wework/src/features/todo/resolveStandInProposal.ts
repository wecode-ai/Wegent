import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import type {
  StandInExecutorApi,
  StandInProposal,
  StandInProposalTransferRecovery,
} from '@/api/standIn'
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

interface ActiveTransferRecovery {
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

function hydrateRecovery(raw: StandInProposalTransferRecovery): ActiveTransferRecovery {
  return {
    originalBefore: structuredClone(raw.originalBefore),
    expectedDeviceVersions: new Map(Object.entries(raw.expectedDeviceVersions)),
    movedRoles: new Map(Object.entries(raw.movedRoles)),
    appliedPrimary: Boolean(raw.appliedPrimary),
    appliedLocalRoleIds: new Set(raw.appliedLocalRoleIds),
    removedLocalRoleIds: new Set(raw.removedLocalRoleIds),
    primaryBound: Boolean(raw.primaryBound),
  }
}

function serializeRecovery(state: ActiveTransferRecovery): StandInProposalTransferRecovery {
  return {
    originalBefore: state.originalBefore,
    expectedDeviceVersions: Object.fromEntries(state.expectedDeviceVersions),
    movedRoles: Object.fromEntries(state.movedRoles),
    appliedPrimary: state.appliedPrimary,
    appliedLocalRoleIds: [...state.appliedLocalRoleIds],
    removedLocalRoleIds: [...state.removedLocalRoleIds],
    primaryBound: state.primaryBound,
  }
}

/** Whether a proposal carries durable recovery state matching the current device version. */
export function canResumeStandInProposal(
  proposal: Pick<StandInProposal, 'settings' | 'transferRecovery'>,
  deviceId: string,
  currentVersion: number
): boolean {
  const versions = proposal.transferRecovery?.expectedDeviceVersions
  if (!versions) return false
  const expected = versions[deviceId] ?? versions[proposal.settings.executionDeviceId]
  return expected === currentVersion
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeComparable(key: string, value: unknown): unknown {
  if (key === 'connections' && Array.isArray(value) && value.length === 0) return undefined
  return value
}

function mergeThreeWayValue(
  key: string,
  remoteValue: unknown,
  proposedValue: unknown,
  previousValue: unknown
): unknown {
  const normRemote = normalizeComparable(key, remoteValue)
  const normProposed = normalizeComparable(key, proposedValue)
  const normPrevious = normalizeComparable(key, previousValue)
  if (dequal(normProposed, normPrevious)) return remoteValue
  if (isPlainObject(remoteValue) && isPlainObject(proposedValue) && isPlainObject(previousValue)) {
    const merged: Record<string, unknown> = { ...remoteValue }
    const keys = new Set([
      ...Object.keys(remoteValue),
      ...Object.keys(proposedValue),
      ...Object.keys(previousValue),
    ])
    for (const childKey of keys) {
      const next = mergeThreeWayValue(
        childKey,
        remoteValue[childKey],
        proposedValue[childKey],
        previousValue[childKey]
      )
      if (next === undefined) delete merged[childKey]
      else merged[childKey] = next
    }
    return merged
  }
  if (!dequal(normRemote, normPrevious) && !dequal(normRemote, normProposed)) {
    throw versionConflictError()
  }
  return proposedValue
}

function mergeRemoteRole(
  remoteRole: StandInRole,
  proposed: StandInRole,
  previous?: StandInRole
): StandInRole {
  const merged: Record<string, unknown> = { ...remoteRole }
  const remoteRecord = remoteRole as unknown as Record<string, unknown>
  const proposedRecord = proposed as unknown as Record<string, unknown>
  const previousRecord = previous as unknown as Record<string, unknown> | undefined
  const keys = new Set([
    ...Object.keys(proposedRecord),
    ...(previousRecord ? Object.keys(previousRecord) : []),
  ])
  for (const key of keys) {
    if (REMOTE_PRESERVED_ROLE_FIELDS.has(key) || key === 'executionDeviceId') continue
    const next = previousRecord
      ? mergeThreeWayValue(key, remoteRecord[key], proposedRecord[key], previousRecord[key])
      : proposedRecord[key]
    if (next === undefined) delete merged[key]
    else merged[key] = next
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

async function persistRecoveryCheckpoint(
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

async function reconcileCompensatedSourceVersion(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  origin: ResolvedMoveOrigin,
  recovery: ActiveTransferRecovery,
  markDurable: () => void,
  cause: unknown
): Promise<void> {
  if ((cause as { code?: string } | null)?.code === 'stand_in_role_device_incomplete') return
  const observed = await api.personalGet(userId, origin.sourceDevice).catch(() => null)
  if (
    observed &&
    observed.version > origin.source.version &&
    dequal(stripProfileMetadata(observed), stripProfileMetadata(origin.source))
  ) {
    recovery.expectedDeviceVersions.set(origin.sourceDevice, observed.version)
    markDurable()
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery).catch(
      () => {}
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
  markDurable: () => void,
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
      await reconcileCompensatedSourceVersion(
        api,
        userId,
        deviceId,
        proposalId,
        leaseId,
        origin,
        recovery,
        markDurable,
        cause
      )
      throw cause
    }
    recovery.movedRoles.set(moved.id, moved)
    recovery.expectedDeviceVersions.set(origin.sourceDevice, origin.source.version + 1)
    if (
      moved.executionDeviceId !== origin.sourceDevice &&
      recovery.expectedDeviceVersions.has(moved.executionDeviceId)
    ) {
      recovery.expectedDeviceVersions.set(
        moved.executionDeviceId,
        recovery.expectedDeviceVersions.get(moved.executionDeviceId)! + 2
      )
    }
    markDurable()
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
}

async function applyRemainingLocalChanges(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  proposalId: string,
  leaseId: string,
  proposed: PersonalStandInSettings,
  recovery: ActiveTransferRecovery,
  markDurable: () => void
): Promise<void> {
  const before = recovery.originalBefore
  const beforeById = new Map(before.roles.map(role => [role.id, role]))
  const movedIds = new Set(recovery.movedRoles.keys())
  const primaryChanged = !recovery.appliedPrimary && !dequal(before.primary, proposed.primary)
  const removedIds = before.roles
    .filter(
      role =>
        !recovery.removedLocalRoleIds.has(role.id) &&
        !proposed.roles.some(row => row.id === role.id)
    )
    .map(role => role.id)
  const localChanged = proposed.roles.filter(role => {
    if (movedIds.has(role.id) || recovery.appliedLocalRoleIds.has(role.id)) return false
    const previous = beforeById.get(role.id)
    return !dequal({ ...role, version: undefined }, { ...previous, version: undefined })
  })
  if (!primaryChanged && !removedIds.length && !localChanged.length) return

  let latest = await api.personalGet(userId, deviceId)
  assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
  if (primaryChanged) {
    latest = await api.personalSave(
      userId,
      { ...latest, primary: proposed.primary },
      deviceId,
      undefined,
      { kind: 'update', roleId: '@primary' }
    )
    recovery.appliedPrimary = true
    recovery.expectedDeviceVersions.set(deviceId, latest.version)
    markDurable()
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
  for (const role of localChanged) {
    assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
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
    recovery.appliedLocalRoleIds.add(role.id)
    recovery.expectedDeviceVersions.set(deviceId, latest.version)
    markDurable()
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
  }
  for (const id of removedIds) {
    assertExpectedVersion(latest.version, recovery.expectedDeviceVersions.get(deviceId))
    if (latest.roles.some(row => row.id === id)) {
      latest = await api.personalSave(
        userId,
        { ...latest, roles: latest.roles.filter(row => row.id !== id) },
        deviceId,
        undefined,
        { kind: 'delete', roleId: id }
      )
      recovery.expectedDeviceVersions.set(deviceId, latest.version)
    }
    recovery.removedLocalRoleIds.add(id)
    markDurable()
    await persistRecoveryCheckpoint(api, userId, deviceId, proposalId, leaseId, recovery)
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
  const initialRecovery = proposal.transferRecovery
    ? hydrateRecovery(proposal.transferRecovery)
    : undefined
  const initialBaseline = initialRecovery ? initialRecovery.originalBefore : before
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
    const saved = await api.resolveProposal(userId, deviceId, proposal.id, true)
    return { saved, movedRoles: [] }
  }
  const initialExpectedLocalVersion = initialRecovery
    ? initialRecovery.expectedDeviceVersions.get(deviceId)
    : proposal.settings.version
  assertExpectedVersion(before.version, initialExpectedLocalVersion)

  const preflightVersions = new Map(
    initialRecovery ? initialRecovery.expectedDeviceVersions : [[deviceId, before.version]]
  )
  const initialPendingRoles = initialCrossDeviceRoles.filter(
    plan => !initialRecovery?.movedRoles.has(plan.proposed.id)
  )
  await preflightCrossDeviceTransfers(
    api,
    userId,
    deviceId,
    before,
    initialPendingRoles,
    targetPrimaryDeviceId,
    Boolean(initialRecovery?.primaryBound),
    preflightVersions,
    devices,
    onBindPrimaryDevice
  )

  const leaseId = crypto.randomUUID()
  const claimed = await api.proposalTransfer(userId, deviceId, proposal.id, 'claim', leaseId)
  let hasDurableRecovery = Boolean(claimed.transferRecovery)
  const markDurable = () => {
    hasDurableRecovery = true
  }
  const recovery: ActiveTransferRecovery = claimed.transferRecovery
    ? hydrateRecovery(claimed.transferRecovery)
    : {
        originalBefore: structuredClone(before),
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

  let settledOk = false
  try {
    const crossDeviceRoles = findCrossDeviceRoles(
      recovery.originalBefore,
      proposal.settings,
      deviceId,
      devices
    )
    const pendingRoles = crossDeviceRoles.filter(plan => !recovery.movedRoles.has(plan.proposed.id))
    const postClaimLocal = await api.personalGet(userId, deviceId)
    assertExpectedVersion(postClaimLocal.version, recovery.expectedDeviceVersions.get(deviceId))

    await executeCrossDeviceRoleMoves(
      api,
      userId,
      deviceId,
      proposal.id,
      leaseId,
      pendingRoles,
      recovery,
      markDurable,
      devices
    )
    await applyRemainingLocalChanges(
      api,
      userId,
      deviceId,
      proposal.id,
      leaseId,
      proposal.settings,
      recovery,
      markDurable
    )
    if (targetPrimaryDeviceId && !recovery.primaryBound && onBindPrimaryDevice) {
      const latestLocal = await api.personalGet(userId, deviceId)
      assertExpectedVersion(latestLocal.version, recovery.expectedDeviceVersions.get(deviceId))
      await onBindPrimaryDevice(targetPrimaryDeviceId)
      recovery.primaryBound = true
      markDurable()
      await persistRecoveryCheckpoint(api, userId, deviceId, proposal.id, leaseId, recovery)
    }
    const settled = await api.resolveProposal(userId, deviceId, proposal.id, true, undefined, {
      skipSettingsSave: true,
      leaseId,
    })
    settledOk = true

    const movedRoles = [...recovery.movedRoles.entries()].map(([id, role]) => ({
      id,
      targetDeviceId: role.executionDeviceId,
      role,
    }))
    const appliedRoles = settled.roles.map(role => recovery.movedRoles.get(role.id) ?? role)
    for (const [id, role] of recovery.movedRoles) {
      if (!appliedRoles.some(row => row.id === id)) appliedRoles.push(role)
    }
    return {
      saved: { ...settled, roles: appliedRoles },
      movedRoles,
      targetPrimaryDeviceId,
    }
  } finally {
    if (!settledOk) {
      await api
        .proposalTransfer(
          userId,
          deviceId,
          proposal.id,
          'release',
          leaseId,
          hasDurableRecovery ? serializeRecovery(recovery) : undefined
        )
        .catch(() => {})
    }
  }
}
