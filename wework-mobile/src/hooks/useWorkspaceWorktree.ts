import { useEffect, useMemo, useState } from 'react'

import { mobileOperableDevices } from '@/domain/deviceOrdering'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { DeviceInfo, RuntimeDeviceWorkspace } from '@/types/runtime'
import {
  probeWorkspaceWorktreeAvailability,
  resolveWorkspaceWorktreeAvailability,
  worktreeWorkspaceDeviceId,
  type ProjectWorktreeAvailability,
} from '../../../packages/chat-core/src/worktree-availability'

export type WorkspaceWorktreeApi = Pick<
  RuntimeApi,
  'getWorktreeCapabilities' | 'preflightWorkspace'
>

interface WorktreeSnapshot {
  api: WorkspaceWorktreeApi
  branch: string | null
  key: string | null
  workspaceKey: string
  availability: ProjectWorktreeAvailability
  currentBranch: string | null
  error: unknown
}

export function useWorkspaceWorktree(
  api: WorkspaceWorktreeApi,
  enabled: boolean,
  workspace: RuntimeDeviceWorkspace | null,
  devices: DeviceInfo[],
  branch: string | null,
  preference?: { loading: boolean; session: string | null }
) {
  const [snapshot, setSnapshot] = useState<WorktreeSnapshot | null>(null)
  const [revision, setRevision] = useState(0)
  const deviceId = worktreeWorkspaceDeviceId(workspace)
  const device = useMemo(() => {
    if (deviceId == null) return undefined
    return mobileOperableDevices(devices).find(
      item =>
        item.device_id === deviceId ||
        item.runtime_routes?.some(route => route.device_id === deviceId)
    )
  }, [devices, deviceId])
  const workspaceKey = JSON.stringify([
    preference?.session,
    workspace?.deviceId,
    deviceId,
    workspace?.workspacePath,
    workspace?.repoRootFingerprint,
  ])
  const key = JSON.stringify([
    workspaceKey,
    enabled,
    revision,
    workspace?.available,
    workspace?.workspaceKind,
    workspace?.worktreeId,
    device?.device_id,
    device?.status,
    device?.runtime_routes,
    device?.runtime_features?.worktrees,
  ])
  const loading = preference?.loading === true
  const sameWorkspace = snapshot?.api === api && snapshot.workspaceKey === workspaceKey
  const current =
    sameWorkspace && snapshot.key === key && !loading && snapshot.branch === branch
      ? snapshot
      : null
  const initial = resolveWorkspaceWorktreeAvailability({ workspace, device })

  useEffect(() => {
    // Keep the displayed branch while refocusing, never its previous eligibility.
    if (snapshot && !sameWorkspace) setSnapshot(null)
    else if (snapshot?.key && snapshot.key !== key) setSnapshot({ ...snapshot, key: null })
    // Restoring project preferences can temporarily hide the branch for the
    // same focused workspace. Only reuse a successful, identical probe.
    if (!enabled || !workspace || !device || loading || current?.availability.available) return
    let active = true
    let currentBranch: string | null = null
    let error: unknown = null
    const recordFailure = (cause: unknown): never => {
      error = cause
      throw cause
    }
    void probeWorkspaceWorktreeAvailability({
      api: {
        getWorktreeCapabilities: input => api.getWorktreeCapabilities(input).catch(recordFailure),
        preflightWorktree: async input => {
          const result = await api.preflightWorkspace(input).catch(recordFailure)
          if (result.error) error = result
          currentBranch = result.gitRepository ? (result.currentBranch ?? null) : null
          return result
        },
      },
      workspace,
      device,
      ref: branch,
    }).then(availability => {
      if (active)
        setSnapshot({ api, branch, key, workspaceKey, availability, currentBranch, error })
    })
    return () => {
      active = false
    }
    // The key includes protocol identity and capability fields, not object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key, branch, loading])

  return {
    availability: current?.availability ?? initial,
    currentBranch: sameWorkspace ? snapshot.currentBranch : null,
    error: current?.error ?? null,
    retry: () => setRevision(value => value + 1),
  }
}
