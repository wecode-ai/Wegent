import type {
  PersonalStandInSettings,
  StandInIdentity,
  StandInRole,
  StandInSourceConnection,
} from '@/api/personalStandIn'
import type {
  StandInProposal,
  StandInProposalInFlightStep,
  StandInProposalTransferRecovery,
} from '@/api/standIn'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'

export interface ActiveTransferRecovery {
  originalBefore: PersonalStandInSettings
  expectedDeviceVersions: Map<string, number>
  movedRoles: Map<string, StandInRole>
  appliedPrimary: boolean
  appliedLocalRoleIds: Set<string>
  removedLocalRoleIds: Set<string>
  primaryBound: boolean
  inFlight?: StandInProposalInFlightStep
}

const DEVICE_BOUND_ROLE_FIELDS = ['model', 'modelOptions', 'workspace', 'taskPermissions'] as const

const WRITER_STAMPED_IDENTITY_FIELDS = new Set<string>([
  'version',
  'issueTriggerBoundaries',
  'issueCommentBoundaries',
  'participatingIssuesEnabledAfter',
  'independentIssuesEnabledAfter',
  'enabledAfter',
  'projectBoundaries',
])

const READ_PROJECTION_PROFILE_FIELDS = [
  'version',
  'cloudDefinitionRevision',
  'selectionErrors',
  'bindableTeams',
  'teamCopyVersion',
  'teamImportVersion',
  'portableTeam',
  'autoSelect',
] as const

const OWNER_SYSTEM_FIELDS = new Set<string>([
  'id',
  'version',
  'teamRef',
  'migrationSource',
  'previousExecutionDevices',
  'initiative',
  'selfLearningEnabled',
  'selfLearningModel',
  'reviewModel',
  'taskPermissions',
  ...WRITER_STAMPED_IDENTITY_FIELDS,
])

const MOVED_ROLE_PRESERVED_FIELDS = new Set<string>([
  ...OWNER_SYSTEM_FIELDS,
  ...DEVICE_BOUND_ROLE_FIELDS,
])

export function versionConflictError(): Error & { code: 'version_conflict' } {
  return Object.assign(new Error('The source profile changed'), {
    code: 'version_conflict' as const,
  })
}

export function partialTransferDiscardRequiredError(): Error & {
  code: 'stand_in_proposal_partial_transfer'
} {
  return Object.assign(
    new Error(
      'Proposal has partially applied cross-device changes; resume it or explicitly dismiss while keeping applied changes'
    ),
    { code: 'stand_in_proposal_partial_transfer' as const }
  )
}

export function assertExpectedVersion(actual: number, expected: number | undefined): void {
  if (expected !== undefined && actual !== expected) {
    throw versionConflictError()
  }
}

export function sameDevice(a: string, b: string, devices?: readonly DeviceInfo[]): boolean {
  if (a === b) return true
  if (!devices?.length) return false
  const list = [...devices]
  const first = findWorkbenchDevice(list, a)
  const second = findWorkbenchDevice(list, b)
  return Boolean(first && second && first.device_id === second.device_id)
}

export function stripDeviceSpecificFields(role: StandInRole): StandInRole {
  const next = { ...role }
  delete next.model
  delete next.modelOptions
  delete next.workspace
  delete next.taskPermissions
  return next
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pruneUndefined(record: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) delete record[key]
  }
  return record
}

function stripWriterConnection(connection: Record<string, unknown>): Record<string, unknown> {
  const next = { ...connection }
  delete next.enabledAfter
  return pruneUndefined(next)
}

export function stripWriterIdentity(
  identity: StandInIdentity | StandInRole | undefined,
  options?: { ignoreTaskPermissions?: boolean }
): Record<string, unknown> | undefined {
  if (!identity) return undefined
  const next: Record<string, unknown> = { ...(identity as unknown as Record<string, unknown>) }
  for (const key of WRITER_STAMPED_IDENTITY_FIELDS) delete next[key]
  if (options?.ignoreTaskPermissions) delete next.taskPermissions
  if (Array.isArray(next.connections)) {
    next.connections = (next.connections as unknown[]).map(item =>
      isPlainObject(item) ? stripWriterConnection(item) : item
    )
  }
  return pruneUndefined(next)
}

export function stripWriterProfile(
  settings: PersonalStandInSettings,
  options?: { ignoreTaskPermissions?: boolean }
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(settings as unknown as Record<string, unknown>) }
  for (const key of READ_PROJECTION_PROFILE_FIELDS) delete next[key]
  if (settings.primary !== undefined) {
    next.primary = stripWriterIdentity(settings.primary, options)
  } else {
    delete next.primary
  }
  next.roles = settings.roles.map(role => stripWriterIdentity(role, options))
  return pruneUndefined(next)
}

function normalizeComparable(key: string, value: unknown): unknown {
  if (key === 'connections' && Array.isArray(value)) {
    if (value.length === 0) return undefined
    return value.map(item => (isPlainObject(item) ? stripWriterConnection(item) : item))
  }
  return value
}

export function mergeThreeWayValue(
  key: string,
  liveValue: unknown,
  proposedValue: unknown,
  previousValue: unknown
): unknown {
  const normLive = normalizeComparable(key, liveValue)
  const normProposed = normalizeComparable(key, proposedValue)
  const normPrevious = normalizeComparable(key, previousValue)
  if (dequal(normProposed, normPrevious)) return liveValue
  if (isPlainObject(liveValue) && isPlainObject(proposedValue) && isPlainObject(previousValue)) {
    const merged: Record<string, unknown> = { ...liveValue }
    const keys = new Set([
      ...Object.keys(liveValue),
      ...Object.keys(proposedValue),
      ...Object.keys(previousValue),
    ])
    for (const childKey of keys) {
      const next = mergeThreeWayValue(
        childKey,
        liveValue[childKey],
        proposedValue[childKey],
        previousValue[childKey]
      )
      if (next === undefined) delete merged[childKey]
      else merged[childKey] = next
    }
    return merged
  }
  if (!dequal(normLive, normPrevious) && !dequal(normLive, normProposed)) {
    throw versionConflictError()
  }
  return proposedValue
}

export function hasProposalIdentityChanges(
  base: StandInIdentity | StandInRole | undefined,
  proposed: StandInIdentity | StandInRole | undefined
): boolean {
  if (!base && !proposed) return false
  if (!base || !proposed) return true
  const baseRecord = base as unknown as Record<string, unknown>
  const proposedRecord = proposed as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(baseRecord), ...Object.keys(proposedRecord)])
  for (const key of keys) {
    if (OWNER_SYSTEM_FIELDS.has(key) || key === 'executionDeviceId') continue
    if (
      !dequal(
        normalizeComparable(key, baseRecord[key]),
        normalizeComparable(key, proposedRecord[key])
      )
    ) {
      return true
    }
  }
  return false
}

export function mergeThreeWayMovedRole(
  liveRole: StandInRole,
  proposed: StandInRole,
  previous?: StandInRole,
  devices?: readonly DeviceInfo[]
): StandInRole {
  const merged: Record<string, unknown> = { ...liveRole }
  const liveRecord = liveRole as unknown as Record<string, unknown>
  const proposedRecord = proposed as unknown as Record<string, unknown>
  const previousRecord = previous as unknown as Record<string, unknown> | undefined
  if (previous) {
    const proposalChangedDevice = !sameDevice(
      proposed.executionDeviceId,
      previous.executionDeviceId,
      devices
    )
    if (proposalChangedDevice) {
      const liveChangedDevice = !sameDevice(
        liveRole.executionDeviceId,
        previous.executionDeviceId,
        devices
      )
      if (
        liveChangedDevice &&
        !sameDevice(liveRole.executionDeviceId, proposed.executionDeviceId, devices)
      ) {
        throw versionConflictError()
      }
      merged.executionDeviceId = proposed.executionDeviceId
    }
  } else {
    merged.executionDeviceId = proposed.executionDeviceId
  }
  const keys = new Set([
    ...Object.keys(proposedRecord),
    ...(previousRecord ? Object.keys(previousRecord) : []),
  ])
  for (const key of keys) {
    if (MOVED_ROLE_PRESERVED_FIELDS.has(key) || key === 'executionDeviceId') continue
    const next = previousRecord
      ? mergeThreeWayValue(key, liveRecord[key], proposedRecord[key], previousRecord[key])
      : proposedRecord[key]
    if (next === undefined) delete merged[key]
    else merged[key] = next
  }
  return stripDeviceSpecificFields(merged as unknown as StandInRole)
}

export function mergeThreeWayLocalIdentity<T extends StandInIdentity | StandInRole>(
  live: T | undefined,
  proposed: T,
  previous: T | undefined
): T {
  if (!live) {
    if (previous) throw versionConflictError()
    return proposed
  }
  if (!previous) throw versionConflictError()
  const merged: Record<string, unknown> = { ...(live as unknown as Record<string, unknown>) }
  const liveRecord = live as unknown as Record<string, unknown>
  const proposedRecord = proposed as unknown as Record<string, unknown>
  const previousRecord = previous as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(proposedRecord), ...Object.keys(previousRecord)])
  for (const key of keys) {
    if (OWNER_SYSTEM_FIELDS.has(key) || key === 'executionDeviceId') continue
    const next = mergeThreeWayValue(key, liveRecord[key], proposedRecord[key], previousRecord[key])
    if (next === undefined) delete merged[key]
    else merged[key] = next
  }
  return merged as unknown as T
}

export function hasPortableSettingsChange(
  previous: StandInIdentity | StandInRole | undefined,
  next: StandInIdentity | StandInRole | undefined
): boolean {
  if (!previous || !next) return false
  return (
    previous.enabled !== next.enabled ||
    (previous.preferences ?? '') !== (next.preferences ?? '') ||
    previous.goalMode !== next.goalMode ||
    !dequal(previous.channelTaskPolicy, next.channelTaskPolicy) ||
    !dequal(previous.collaboration?.policy, next.collaboration?.policy) ||
    !dequal(previous.calendar?.policy, next.calendar?.policy)
  )
}

export function hydrateRecovery(raw: StandInProposalTransferRecovery): ActiveTransferRecovery {
  return {
    originalBefore: structuredClone(raw.originalBefore),
    expectedDeviceVersions: new Map(Object.entries(raw.expectedDeviceVersions)),
    movedRoles: new Map(Object.entries(raw.movedRoles)),
    appliedPrimary: Boolean(raw.appliedPrimary),
    appliedLocalRoleIds: new Set(raw.appliedLocalRoleIds),
    removedLocalRoleIds: new Set(raw.removedLocalRoleIds),
    primaryBound: Boolean(raw.primaryBound),
    ...(raw.inFlight ? { inFlight: structuredClone(raw.inFlight) } : {}),
  }
}

export function serializeRecovery(state: ActiveTransferRecovery): StandInProposalTransferRecovery {
  return {
    originalBefore: state.originalBefore,
    expectedDeviceVersions: Object.fromEntries(state.expectedDeviceVersions),
    movedRoles: Object.fromEntries(state.movedRoles),
    appliedPrimary: state.appliedPrimary,
    appliedLocalRoleIds: [...state.appliedLocalRoleIds],
    removedLocalRoleIds: [...state.removedLocalRoleIds],
    primaryBound: state.primaryBound,
    ...(state.inFlight ? { inFlight: state.inFlight } : {}),
  }
}

/** Whether a proposal's recovery state holds uncompensated or in-flight cross-device work. */
export function hasUnrevertedTransferWork(
  recovery: StandInProposalTransferRecovery | ActiveTransferRecovery | null | undefined
): boolean {
  if (!recovery) return false
  const hasMoved =
    recovery.movedRoles instanceof Map
      ? recovery.movedRoles.size > 0
      : Object.keys(recovery.movedRoles).length > 0
  const hasLocalApplied =
    recovery.appliedLocalRoleIds instanceof Set
      ? recovery.appliedLocalRoleIds.size > 0
      : recovery.appliedLocalRoleIds.length > 0
  const hasLocalRemoved =
    recovery.removedLocalRoleIds instanceof Set
      ? recovery.removedLocalRoleIds.size > 0
      : recovery.removedLocalRoleIds.length > 0
  return (
    hasMoved ||
    Boolean(recovery.appliedPrimary) ||
    hasLocalApplied ||
    hasLocalRemoved ||
    Boolean(recovery.primaryBound) ||
    Boolean(recovery.inFlight)
  )
}

/** Whether a proposal carries durable recovery state compatible with the current device version. */
export function canResumeStandInProposal(
  proposal: Pick<StandInProposal, 'settings' | 'transferRecovery'>,
  deviceId: string,
  currentVersion: number
): boolean {
  const recovery = proposal.transferRecovery
  if (!recovery) return false
  const expected =
    recovery.expectedDeviceVersions[deviceId] ??
    recovery.expectedDeviceVersions[proposal.settings.executionDeviceId]
  if (expected === currentVersion) return true
  const inFlight = recovery.inFlight
  if (!inFlight) return false
  if (inFlight.kind === 'move_role') {
    if (
      inFlight.sourceDeviceId === deviceId &&
      currentVersion >= inFlight.sourceVersion &&
      currentVersion <= inFlight.sourceVersion + 2
    ) {
      return true
    }
    if (inFlight.targetDeviceId === deviceId && currentVersion >= inFlight.targetVersion) {
      return true
    }
  } else if (
    (inFlight.kind === 'local_primary' ||
      inFlight.kind === 'local_role' ||
      inFlight.kind === 'remove_local_role') &&
    inFlight.deviceId === deviceId &&
    (currentVersion === inFlight.sourceVersion || currentVersion === inFlight.sourceVersion + 1)
  ) {
    return true
  }
  return false
}

export function connectionsMatchWithoutWriterMetadata(
  a: StandInSourceConnection[] | undefined,
  b: StandInSourceConnection[] | undefined
): boolean {
  return dequal(normalizeComparable('connections', a), normalizeComparable('connections', b))
}

export function mergeCloudPortableFields<T extends StandInIdentity | StandInRole>(
  live: T,
  wanted: T,
  prev: T | undefined
): { merged: T; needsSync: boolean; portableChanged: boolean } {
  const merged = structuredClone(live)
  let needsSync = false
  let portableChanged = false
  const reconcileField = <K extends 'enabled' | 'preferences' | 'goalMode' | 'channelTaskPolicy'>(
    key: K
  ) => {
    const normalize = (value: T[K] | undefined) => (key === 'preferences' ? (value ?? '') : value)
    const prevVal = normalize(prev?.[key])
    const wantedVal = normalize(wanted[key])
    const liveVal = normalize(live[key])
    if (dequal(wantedVal, prevVal)) return
    if (dequal(liveVal, wantedVal)) return
    if (!dequal(liveVal, prevVal)) throw versionConflictError()
    ;(merged as unknown as Record<string, unknown>)[key] = structuredClone(wanted[key])
    needsSync = true
    portableChanged = true
  }
  reconcileField('enabled')
  reconcileField('preferences')
  reconcileField('goalMode')
  reconcileField('channelTaskPolicy')

  const prevCollabPolicy = prev?.collaboration?.policy
  const wantedCollabPolicy = wanted.collaboration?.policy
  const liveCollabPolicy = live.collaboration?.policy
  if (!dequal(wantedCollabPolicy, prevCollabPolicy)) {
    if (!dequal(liveCollabPolicy, wantedCollabPolicy)) {
      if (!dequal(liveCollabPolicy, prevCollabPolicy)) throw versionConflictError()
      merged.collaboration = merged.collaboration
        ? {
            ...merged.collaboration,
            policy: structuredClone(wantedCollabPolicy),
          }
        : wanted.collaboration
          ? structuredClone(wanted.collaboration)
          : undefined
      needsSync = true
      portableChanged = true
    }
  }

  const prevCalendarPolicy = prev?.calendar?.policy
  const wantedCalendarPolicy = wanted.calendar?.policy
  const liveCalendarPolicy = live.calendar?.policy
  if (!dequal(wantedCalendarPolicy, prevCalendarPolicy)) {
    if (!dequal(liveCalendarPolicy, wantedCalendarPolicy)) {
      if (!dequal(liveCalendarPolicy, prevCalendarPolicy)) throw versionConflictError()
      merged.calendar = wantedCalendarPolicy
        ? { policy: structuredClone(wantedCalendarPolicy) }
        : undefined
      needsSync = true
      portableChanged = true
    }
  }

  return { merged, needsSync, portableChanged }
}

export function planRoleCloudMerge(
  liveRole: StandInRole,
  wantedRole: StandInRole,
  prevRole: StandInRole,
  devices?: readonly DeviceInfo[]
): {
  merged: StandInRole
  needsSync: boolean
  nonDeviceCloudChanged: boolean
  portableChanged: boolean
} {
  const {
    merged,
    needsSync: portableNeedsSync,
    portableChanged,
  } = mergeCloudPortableFields(liveRole, wantedRole, prevRole)
  let needsSync = portableNeedsSync
  let nonDeviceCloudChanged = false

  if (wantedRole.name !== prevRole.name) {
    if (liveRole.name !== wantedRole.name) {
      if (liveRole.name !== prevRole.name) throw versionConflictError()
      merged.name = wantedRole.name
      needsSync = true
      nonDeviceCloudChanged = true
    }
  }
  if (wantedRole.prompt !== prevRole.prompt) {
    if (liveRole.prompt !== wantedRole.prompt) {
      if (liveRole.prompt !== prevRole.prompt) throw versionConflictError()
      merged.prompt = wantedRole.prompt
      needsSync = true
      nonDeviceCloudChanged = true
    }
  }
  if (!sameDevice(wantedRole.executionDeviceId, prevRole.executionDeviceId, devices)) {
    if (!sameDevice(liveRole.executionDeviceId, wantedRole.executionDeviceId, devices)) {
      if (!sameDevice(liveRole.executionDeviceId, prevRole.executionDeviceId, devices)) {
        throw versionConflictError()
      }
      merged.executionDeviceId = wantedRole.executionDeviceId
      needsSync = true
    }
  }
  return { merged, needsSync, nonDeviceCloudChanged, portableChanged }
}

export function cloudRoleFieldsMatch(
  a: StandInRole,
  b: StandInRole,
  devices?: readonly DeviceInfo[]
): boolean {
  return (
    a.name === b.name &&
    a.prompt === b.prompt &&
    sameDevice(a.executionDeviceId, b.executionDeviceId, devices) &&
    a.enabled === b.enabled &&
    (a.preferences ?? '') === (b.preferences ?? '') &&
    a.goalMode === b.goalMode &&
    dequal(a.channelTaskPolicy, b.channelTaskPolicy) &&
    dequal(a.collaboration?.policy, b.collaboration?.policy) &&
    dequal(a.calendar?.policy, b.calendar?.policy) &&
    dequal(a.taskPermissions, b.taskPermissions)
  )
}
