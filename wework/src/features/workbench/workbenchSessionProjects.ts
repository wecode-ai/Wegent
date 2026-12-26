import type { WorkbenchSessionState } from './workbenchSessionState'
import type { WorkbenchSessionOperations } from './workbenchSessionOperations'
import type { WorkbenchSessionInput } from './workbenchSession'
import type { RemoteHostRetentionPlan } from './workbenchCloudStatus'
import { assertLocalRuntimeSidebarIdentity } from '@/lib/local-runtime-sidebar-identity'
import {
  findActiveRuntimeProjectId,
  getRuntimeProjectActivation,
} from '@/lib/runtime-project-state'
import { findFirstSelectableProject } from './workbenchProviderHelpers'
import { readLastProjectId } from './workbenchRuntimeHelpers'
import { parseRuntimeTaskRoute } from '@/lib/navigation'
import { stripAppBasePath } from '@/config/runtime'
interface Owner {
  state: WorkbenchSessionState
  operations: WorkbenchSessionOperations
  inputs(): WorkbenchSessionInput
  isHeld(): boolean
  canNavigate(): boolean
  canSyncRemote(): boolean
  ownershipKey: string
}
/** Project restoration and native synchronization follow accepted state and owner activation events. */
export function createWorkbenchSessionProjects(owner: Owner) {
  const refs = owner.state.resources
  let previousState: ReturnType<WorkbenchSessionState['getSnapshot']>['state'] | null = null
  let previousInput: WorkbenchSessionInput | null = null
  let previousRemote = false
  let previousRetention: RemoteHostRetentionPlan | undefined = undefined
  let lastMirroredTargetKey = ''
  let lastMirroredProjectsById = new Map<string, { hostId: string; serialized: string }>()
  let lastPrunedSignature = ''
  let remoteRead = 0
  let activationRead = 0
  const buildRetentionSignature = (retention: RemoteHostRetentionPlan) =>
    `${retention.accountScope ?? ''}\0${retention.retainedHostIds.join('\0')}\0${(retention.removedHostIds ?? []).join('\0')}`
  const planRemoteProjectSync = <T extends { id: string; hostId: string }>(
    projects: T[],
    targetKey: string,
    retention?: RemoteHostRetentionPlan
  ) => {
    const isIncremental = Boolean(lastMirroredTargetKey) && lastMirroredTargetKey === targetKey
    const entries = projects.map(project => ({
      id: project.id,
      hostId: project.hostId,
      serialized: JSON.stringify(project),
      project,
    }))
    const changedProjects = !isIncremental
      ? projects
      : entries
          .filter(entry => lastMirroredProjectsById.get(entry.id)?.serialized !== entry.serialized)
          .map(entry => entry.project)
    const removedProjectIds: string[] = []
    if (isIncremental && lastMirroredProjectsById.size > 0) {
      const currentIds = new Set(entries.map(entry => entry.id))
      const activeHostIds = new Set(entries.map(entry => entry.hostId))
      const retainedHostSet = retention ? new Set(retention.retainedHostIds) : null
      for (const [previousId, previous] of lastMirroredProjectsById) {
        if (currentIds.has(previousId)) continue
        if (activeHostIds.has(previous.hostId) || retainedHostSet?.has(previous.hostId)) {
          removedProjectIds.push(previousId)
        }
      }
      removedProjectIds.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    }
    const hasProjectDelta = !isIncremental
      ? entries.length > 0
      : changedProjects.length > 0 || removedProjectIds.length > 0
    // Only the in-flight signature ignores snapshot order. New projects must
    // reach the executor in the order in which they appeared in the catalog.
    const projectsSignature = `${targetKey}\0[${entries
      .map(entry => entry.serialized)
      .sort()
      .join(',')}]`
    return {
      isIncremental,
      entries,
      changedProjects,
      removedProjectIds,
      hasProjectDelta,
      projectsSignature,
    }
  }
  function restore() {
    const state = owner.state.getSnapshot().state
    if (
      refs.lastProjectRestoreAttemptedRef.current ||
      !state.runtimeWork ||
      state.runtimeWorkLoad.phase === 'loading' ||
      state.runtimeWorkLoad.phase === 'refreshing'
    )
      return
    if (
      refs.projectSelectionStartedRef.current ||
      parseRuntimeTaskRoute(stripAppBasePath(window.location.pathname), window.location.search) ||
      state.currentProject ||
      state.currentRuntimeTask ||
      state.standaloneWorkspacePath
    ) {
      refs.lastProjectRestoreAttemptedRef.current = true
      return
    }
    const last = readLastProjectId(owner.ownershipKey)
    refs.lastProjectRestoreAttemptedRef.current = true
    const project = findFirstSelectableProject(
      state.projects,
      state.runtimeWork,
      last === undefined ? [findActiveRuntimeProjectId(state.runtimeWork)] : [last]
    )
    if (project) owner.state.dispatch({ type: 'project_selected', project })
  }
  function syncRemote() {
    const input = owner.inputs()
    const readIdentity = input.services.getLocalRuntimeSidebarIdentity
    const state = owner.state.getSnapshot().state
    const read = ++remoteRead
    if (!owner.canSyncRemote() || !readIdentity || !state.runtimeWork) return
    let signature = ''
    let pruneSignature = ''
    let attempt: typeof refs.remoteProjectSyncAttemptRef.current = null
    void (async () => {
      const identity = await readIdentity()
      if (!owner.isHeld() || read !== remoteRead || !identity || !owner.canSyncRemote()) return
      const projects = input.getRemoteProjectRegistrations(identity)
      const retention = input.getRemoteHostRetention?.()
      const accountScope = retention?.accountScope ?? input.getRemoteAccountScope?.()
      if (!projects.length && !retention) {
        refs.remoteProjectSyncSignatureRef.current = ''
        lastMirroredTargetKey = ''
        lastMirroredProjectsById.clear()
        return
      }
      if (!refs.remoteProjectSyncSignatureRef.current) {
        lastMirroredTargetKey = ''
        lastMirroredProjectsById.clear()
      }
      const targetKey = JSON.stringify({ identity, accountScope })
      const { hasProjectDelta, projectsSignature } = planRemoteProjectSync(
        projects,
        targetKey,
        retention
      )
      const needsMirror = hasProjectDelta
      if (retention) {
        pruneSignature = buildRetentionSignature(retention)
        signature = needsMirror
          ? `${projectsSignature}\0${pruneSignature}`
          : `prune\0${pruneSignature}`
        if (!needsMirror && lastPrunedSignature === pruneSignature) return
      } else {
        if (!needsMirror) return
        signature = projectsSignature
        if (refs.remoteProjectSyncSignatureRef.current === signature) return
      }
      refs.remoteProjectSyncSignatureRef.current = signature
      const revision = refs.remoteProjectSyncRevisionRef.current
      attempt = {
        signature,
        queued: true,
        activationRevision: refs.remoteProjectSyncActivationRevisionRef.current,
      }
      refs.remoteProjectSyncAttemptRef.current = attempt
      const syncResult = await input.enqueueRemoteProjectStateMutation(async () => {
        const current = () =>
          owner.isHeld() &&
          refs.remoteProjectSyncAttemptRef.current === attempt &&
          revision === refs.remoteProjectSyncRevisionRef.current &&
          refs.remoteProjectSyncSignatureRef.current === signature
        if (!current()) {
          if (refs.remoteProjectSyncAttemptRef.current === attempt) {
            refs.remoteProjectSyncAttemptRef.current = null
            if (refs.remoteProjectSyncSignatureRef.current === signature)
              refs.remoteProjectSyncSignatureRef.current = ''
          }
          return
        }
        assertLocalRuntimeSidebarIdentity(identity, await readIdentity())
        if (!current() || !attempt) return
        attempt.queued = false
        const currentProjects = input.getRemoteProjectRegistrations(identity)
        const currentRetention = input.getRemoteHostRetention?.()
        const currentAccountScope =
          currentRetention?.accountScope ?? input.getRemoteAccountScope?.()
        const currentTargetKey = JSON.stringify({ identity, accountScope: currentAccountScope })
        const {
          isIncremental,
          entries: currentEntries,
          changedProjects: currentChangedProjects,
          removedProjectIds: currentRemovedProjectIds,
          hasProjectDelta: currentHasProjectDelta,
          projectsSignature: currentProjectsSignature,
        } = planRemoteProjectSync(currentProjects, currentTargetKey, currentRetention)
        const sendMirror = currentHasProjectDelta
        const sendPrune = Boolean(currentRetention)
        if (!sendMirror && !sendPrune) {
          return {
            synced: false,
            mirroredProjectCount: 0,
            sentPruneSignature: '',
            targetKey: '',
            currentEntries: [] as Array<{ id: string; hostId: string; serialized: string }>,
            currentProjectsSignature: '',
          }
        }
        const useIncremental = isIncremental && sendMirror
        const projectsToSend = sendMirror ? currentChangedProjects : []
        const sentPruneSignature = currentRetention ? buildRetentionSignature(currentRetention) : ''
        const response = await input.executorClient.runtime.syncRuntimeRemoteProjects(
          {
            deviceId: identity.deviceId,
            projects: projectsToSend,
            ...(useIncremental ? { incremental: true } : {}),
            ...(useIncremental && currentRemovedProjectIds.length > 0
              ? { removedProjectIds: currentRemovedProjectIds }
              : {}),
            ...(currentAccountScope ? { accountScope: currentAccountScope } : {}),
            ...(currentRetention ? { retainedHostIds: currentRetention.retainedHostIds } : {}),
            ...(currentRetention?.removedHostIds?.length
              ? { removedHostIds: currentRetention.removedHostIds }
              : {}),
          },
          { localSidebarIdentity: identity }
        )
        if (!response.accepted) throw new Error(response.error || 'Failed to sync remote projects')
        return {
          synced: true,
          mirroredProjectCount:
            projectsToSend.length + (useIncremental ? currentRemovedProjectIds.length : 0),
          sentPruneSignature,
          targetKey: currentTargetKey,
          currentEntries: currentEntries.map(({ id, hostId, serialized }) => ({
            id,
            hostId,
            serialized,
          })),
          currentProjectsSignature,
        }
      })
      if (syncResult && owner.isHeld()) {
        if (!syncResult.synced) {
          if (refs.remoteProjectSyncSignatureRef.current === signature) {
            refs.remoteProjectSyncSignatureRef.current = ''
          }
          return
        }
        lastMirroredTargetKey = syncResult.targetKey
        lastMirroredProjectsById = new Map(
          syncResult.currentEntries.map(({ id, hostId, serialized }) => [
            id,
            { hostId, serialized },
          ])
        )
        const stableSignature = syncResult.currentEntries.length
          ? syncResult.currentProjectsSignature
          : ''
        if (syncResult.sentPruneSignature) {
          lastPrunedSignature = syncResult.sentPruneSignature
        }
        // Restore stable signature when this sync was current or a cancelled follow-up cleared the ref;
        // if a prune was dropped before dispatch, lastPrunedSignature remains unset so recovery retries.
        if (
          refs.remoteProjectSyncSignatureRef.current === signature ||
          refs.remoteProjectSyncSignatureRef.current === ''
        ) {
          refs.remoteProjectSyncSignatureRef.current = stableSignature
        }
        if (syncResult.mirroredProjectCount === 0) {
          await owner.operations.stableRefreshWorkLists({ refreshDevices: false, syncCloud: false })
        } else {
          await owner.operations.stableRefreshWorkLists()
        }
      }
    })().catch(error => {
      if (!owner.isHeld()) return
      if (
        attempt &&
        refs.remoteProjectSyncAttemptRef.current === attempt &&
        refs.remoteProjectSyncSignatureRef.current === signature
      ) {
        if (pruneSignature && lastPrunedSignature === pruneSignature) lastPrunedSignature = ''
        refs.remoteProjectSyncSignatureRef.current = ''
        refs.remoteProjectSyncAttemptRef.current = null
        if (
          owner.canSyncRemote() &&
          refs.remoteProjectSyncActivationRevisionRef.current > attempt.activationRevision
        )
          syncRemote()
      }
      owner.state.dispatch({
        type: 'error_set',
        error: error instanceof Error ? error.message : String(error),
      })
      console.warn('[Wework] Failed to sync remote projects into Codex global state', error)
    })
  }
  function activateProject() {
    const read = ++activationRead
    const input = owner.inputs()
    const state = owner.state.getSnapshot().state
    if (state.currentRuntimeTask) {
      refs.projectActivationSignatureRef.current = ''
      return
    }
    const readIdentity = input.services.getLocalRuntimeSidebarIdentity
    if (
      !owner.canNavigate() ||
      !readIdentity ||
      !state.devices.some(device => device.device_type === 'local')
    )
      return
    void (async () => {
      const identity = await readIdentity()
      if (!owner.isHeld() || read !== activationRead || !owner.canNavigate() || !identity) return
      const latest = owner.state.getSnapshot().state
      const activation = getRuntimeProjectActivation(
        latest.runtimeWork,
        latest.currentProject?.id,
        identity.deviceId,
        latest.devices,
        identity
      )
      if (!activation) {
        refs.projectActivationSignatureRef.current = ''
        return
      }
      const signature = JSON.stringify({ activation, identity })
      if (refs.projectActivationSignatureRef.current === signature) return
      refs.projectActivationSignatureRef.current = signature
      await input.executorClient.runtime.activateRuntimeProject(activation, {
        localSidebarIdentity: identity,
      })
    })().catch(error => {
      if (!owner.isHeld()) return
      refs.projectActivationSignatureRef.current = ''
      console.warn('[Wework] Failed to save the active Codex project', error)
    })
  }
  return {
    reconcile() {
      const state = owner.state.getSnapshot().state
      const input = owner.inputs()
      const active = owner.canSyncRemote()
      const activationChanged = active !== previousRemote
      if (active && !previousRemote) refs.remoteProjectSyncActivationRevisionRef.current += 1
      if (!active && previousRemote) {
        refs.remoteProjectSyncRevisionRef.current += 1
        const attempt = refs.remoteProjectSyncAttemptRef.current
        if (attempt?.queued && refs.remoteProjectSyncSignatureRef.current === attempt.signature) {
          refs.remoteProjectSyncSignatureRef.current = ''
          refs.remoteProjectSyncAttemptRef.current = null
        }
      }
      const retention = input.getRemoteHostRetention?.()
      const retentionChanged = retention !== previousRetention
      const dataChanged =
        !previousState ||
        previousState.runtimeWork !== state.runtimeWork ||
        previousState.devices !== state.devices
      const serviceChanged =
        previousInput?.executorClient !== input.executorClient ||
        previousInput?.services.getLocalRuntimeSidebarIdentity !==
          input.services.getLocalRuntimeSidebarIdentity
      const selectionChanged =
        !previousState ||
        previousState.currentProject !== state.currentProject ||
        previousState.currentRuntimeTask !== state.currentRuntimeTask
      previousState = state
      previousInput = input
      previousRemote = active
      previousRetention = retention
      if (owner.canNavigate()) restore()
      if (dataChanged || activationChanged || serviceChanged || retentionChanged) syncRemote()
      if (dataChanged || activationChanged || serviceChanged || selectionChanged) activateProject()
    },
    suspend() {
      remoteRead += 1
      activationRead += 1
      previousState = null
      previousInput = null
      previousRemote = false
      previousRetention = undefined
      lastMirroredTargetKey = ''
      lastMirroredProjectsById.clear()
      lastPrunedSignature = ''
    },
  }
}
