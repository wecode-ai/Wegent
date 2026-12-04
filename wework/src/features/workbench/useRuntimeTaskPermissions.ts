import type { StandInTaskPermissions } from '@/api/personalStandIn'
import type { StandInTaskPermissionSnapshot } from '@/api/standIn'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import { useRef, useState } from 'react'
import { isNewerRuntimeTaskSnapshotRevision } from './runtimeTaskLifecycle/projection'
import type { RefreshWorkLists } from './workbenchContextTypes'
import type { WorkbenchServices } from './workbenchServices'

type ComposerControls = Pick<ProjectChatControls, 'permissionControls' | 'permissionError'>
const NO_TASK_PERMISSIONS: ComposerControls = {}
const HIDDEN_TASK_PERMISSIONS: ComposerControls = { permissionControls: null }

export function isAssistantIssueTaskOrigin(
  origin: unknown
): origin is { userId?: number; publicConversation?: boolean } {
  return (
    typeof origin === 'object' &&
    origin !== null &&
    'type' in origin &&
    origin.type === 'issue_dispatch' &&
    'initiatedBy' in origin &&
    origin.initiatedBy === 'stand_in'
  )
}

interface PermissionMutation {
  scope: string
  pending?: boolean
  snapshot: StandInTaskPermissionSnapshot
  error?: string
}

function samePermissions(left: StandInTaskPermissions, right: StandInTaskPermissions) {
  return (
    left.permissionMode === right.permissionMode &&
    (left.commandApproval ?? 'manual') === (right.commandApproval ?? 'manual')
  )
}

export function useRuntimeTaskPermissions(
  address: RuntimeTaskAddress | null | undefined,
  task: RuntimeTaskSummary | null | undefined,
  userId: number | undefined,
  api: WorkbenchServices['standInApi'],
  refreshWorkLists: RefreshWorkLists,
  active = true,
  retryRead?: (
    address: RuntimeTaskAddress,
    minimumRevision?: string | null
  ) => Promise<StandInTaskPermissionSnapshot | undefined>
): ComposerControls {
  const [mutation, setMutation] = useState<PermissionMutation | null>(null)
  const inFlight = useRef(new Set<string>())
  const handle = task?.runtimeHandle ?? address?.runtimeHandle
  const origin = handle?.origin as
    | { type?: string; userId?: number; initiatedBy?: string }
    | undefined
  const issueTask = isAssistantIssueTaskOrigin(origin)
  const addressPermissions = address?.runtimeHandle?.taskPermissions
  const hasIssueProjection = issueTask && addressPermissions !== undefined
  // An owning-Executor projection supersedes the permission cached in the pane summary.
  const stored = (
    hasIssueProjection ? addressPermissions : (handle?.taskPermissions ?? addressPermissions)
  ) as StandInTaskPermissions | null | undefined
  const scope = JSON.stringify([userId, address?.deviceId, address?.taskId])
  const current = mutation?.scope === scope ? mutation : null
  if (hasIssueProjection && addressPermissions === null && current && !current.pending) {
    setMutation(null)
  }
  const readError = address?.runtimeHandle?.taskPermissionsLoadError
  if (
    address &&
    issueTask &&
    origin.userId === userId &&
    userId !== undefined &&
    task?.status !== 'archived' &&
    addressPermissions === null &&
    typeof readError === 'string'
  ) {
    return {
      ...HIDDEN_TASK_PERMISSIONS,
      permissionError: {
        message: readError,
        retry: active && retryRead ? () => void retryRead(address) : undefined,
      },
    }
  }
  if (
    !address ||
    !stored ||
    task?.status === 'archived' ||
    userId === undefined ||
    origin?.userId !== userId ||
    !api?.setTaskPermissions
  ) {
    return origin?.type === 'stand_in_task' || issueTask
      ? HIDDEN_TASK_PERMISSIONS
      : NO_TASK_PERMISSIONS
  }
  const projectionRevision = address.runtimeHandle?.taskPermissionsSnapshotRevision
  const storedSnapshot = {
    taskPermissions: stored,
    snapshotRevision:
      hasIssueProjection && typeof projectionRevision === 'string'
        ? projectionRevision
        : task?.snapshotRevision,
  }
  let snapshot = current?.snapshot ?? storedSnapshot
  if (
    current &&
    isNewerRuntimeTaskSnapshotRevision(storedSnapshot.snapshotRevision, snapshot.snapshotRevision)
  ) {
    snapshot = storedSnapshot
    setMutation({ ...current, snapshot })
  }
  const permissions = snapshot.taskPermissions
  const save = async (next: StandInTaskPermissions) => {
    if (!active || inFlight.current.has(scope) || samePermissions(permissions, next)) return
    inFlight.current.add(scope)
    setMutation({ scope, pending: true, snapshot })
    try {
      const result = await api.setTaskPermissions(userId, address.deviceId, address.taskId, next)
      setMutation(value => {
        if (value?.scope !== scope) return value
        const newer = isNewerRuntimeTaskSnapshotRevision(
          value.snapshot.snapshotRevision,
          result.snapshotRevision
        )
        return { scope, snapshot: newer ? value.snapshot : result }
      })
    } catch (cause) {
      reportStandInError('save_task_permissions', cause, address.deviceId)
      const error = getStandInErrorMessage(cause, 'task_permissions_save_failed')
      // A disconnected caller can lose the receipt after the executor saves.
      let recovered: StandInTaskPermissionSnapshot | undefined
      if (hasIssueProjection && retryRead) {
        recovered = await retryRead(address, snapshot.snapshotRevision)
      } else {
        void refreshWorkLists({ refreshDevices: false }).catch(cause =>
          reportStandInError('refresh_task_permissions', cause, address.deviceId)
        )
      }
      setMutation(value => {
        if (value?.scope !== scope) return value
        const latest =
          recovered &&
          !isNewerRuntimeTaskSnapshotRevision(
            value.snapshot.snapshotRevision,
            recovered.snapshotRevision
          )
            ? recovered
            : value.snapshot
        return {
          scope,
          snapshot: latest,
          error: recovered && samePermissions(latest.taskPermissions, next) ? undefined : error,
        }
      })
    } finally {
      inFlight.current.delete(scope)
    }
  }
  return {
    permissionControls: {
      value: permissions.permissionMode,
      commandApproval: permissions.commandApproval ?? 'manual',
      disabled: !active || current?.pending === true,
      onChange: (permissionMode, commandApproval = permissions.commandApproval) => {
        void save({ permissionMode, commandApproval })
      },
      onCommandApprovalChange: commandApproval => {
        void save({ permissionMode: permissions.permissionMode, commandApproval })
      },
    },
    permissionError: current?.error
      ? {
          message: current.error,
          dismiss: () => {
            setMutation(value => (value?.scope === scope ? { ...value, error: undefined } : value))
          },
        }
      : undefined,
  }
}
