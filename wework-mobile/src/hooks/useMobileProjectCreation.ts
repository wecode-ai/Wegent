import { projectDirectoryName } from '@/domain/runtimeConversationWorkspace'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import * as Crypto from 'expo-crypto'
import { useCallback, type RefObject } from 'react'
import { mobileExecutionTargetId, mobileProjectCreatableDevices } from '@/domain/deviceOrdering'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectRef,
  RuntimeWorkListResponse,
} from '@/types/runtime'
import { messageFrom } from './mobileRuntimeHelpers'

export function useMobileProjectCreation({
  api,
  devices,
  selectedDeviceIdRef,
  selectionRevisionRef,
  workRef,
  publishSelectedDevice,
  reloadWork,
  startNewConversation,
  setLoading,
  setError,
}: {
  api: RuntimeApi
  devices: RefObject<DeviceInfo[]>
  selectedDeviceIdRef: RefObject<string | null>
  selectionRevisionRef: RefObject<number>
  workRef: RefObject<RuntimeWorkListResponse>
  publishSelectedDevice: (deviceId: string) => unknown
  reloadWork: (deviceId: string) => Promise<RuntimeWorkListResponse>
  startNewConversation: (workspace: RuntimeDeviceWorkspace, project: RuntimeProjectRef) => void
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
}) {
  return useCallback(
    async (
      input: { deviceId: string; workspacePath: string; name: string },
      isFocused: () => boolean
    ) => {
      setLoading(true)
      setError(null)
      try {
        const isTarget = (device: DeviceInfo) => mobileExecutionTargetId(device) === input.deviceId
        let targetIndex = devices.current.findIndex(isTarget)
        const canCreate = () => {
          const inventory = devices.current
          let target = inventory[targetIndex]
          // Reuse only the position. Permissions can change even without a reorder.
          if (targetIndex >= 0 && (!target || !isTarget(target))) {
            targetIndex = inventory.findIndex(isTarget)
            target = inventory[targetIndex]
          }
          return !!target && mobileProjectCreatableDevices([target]).length === 1
        }
        if (!canCreate()) throw new Error('所选设备当前不可创建项目，请检查设备连接和远程任务授权')
        const initialSelection = selectedDeviceIdRef.current
        const revision = selectionRevisionRef.current
        const canContinue = (deviceId: string | null) =>
          selectionRevisionRef.current === revision &&
          selectedDeviceIdRef.current === deviceId &&
          isFocused() &&
          canCreate()
        const path = input.workspacePath.trim()
        const projectKey = Crypto.randomUUID()
        const result = await api.upsertLocalProject({
          deviceId: input.deviceId,
          projectKey,
          roots: [path],
          name: input.name.trim() || projectDirectoryName(path),
        })
        if (!result.accepted) throw new Error(result.error || '项目创建失败')
        const created = { name: result.name, ready: false }
        if (result.projectKey !== projectKey || !canContinue(initialSelection)) return created
        publishSelectedDevice(input.deviceId)
        let work: RuntimeWorkListResponse
        try {
          work = await reloadWork(input.deviceId)
        } catch {
          // The accepted project write must not be retried after a list read fails.
          return created
        }
        // A superseded list request returns its own result without publishing it.
        if (work !== workRef.current || !canContinue(input.deviceId)) return created
        const group = work.projects.find(group => group.project.key === projectKey)
        const workspace = group?.deviceWorkspaces.find(
          candidate =>
            candidate.available &&
            candidate.deviceId === input.deviceId &&
            worktreeWorkspaceDeviceId(candidate) === input.deviceId &&
            candidate.workspacePath === result.roots[0]
        )
        if (workspace && group) startNewConversation(workspace, group.project)
        return { name: result.name, ready: Boolean(workspace) }
      } catch (cause) {
        setError(messageFrom(cause))
        throw cause
      } finally {
        setLoading(false)
      }
    },
    [
      api,
      devices,
      selectedDeviceIdRef,
      selectionRevisionRef,
      workRef,
      publishSelectedDevice,
      reloadWork,
      startNewConversation,
      setLoading,
      setError,
    ]
  )
}
