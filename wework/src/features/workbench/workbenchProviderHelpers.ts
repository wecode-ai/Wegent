import i18n from '@/i18n'
import { withoutPersistentMode } from '@/lib/model-ui'
import type { ProjectWithTasks, RuntimeWorkListResponse } from '@/types/api'
import { findSelectableProject } from './workbenchRuntimeHelpers'
import type {
  ModelCompatibilityDisabledReason,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  UnifiedModel,
  User,
} from '@/types/api'
import type { DeviceUpgradeStatusPayload } from '@/types/device-events'
import type { ScopedDraftStore } from './scopedDraftStore'
import type { useWorkbenchAttachments } from './useWorkbenchAttachments'
import type { MultiAttachmentUploadState } from '@wegent/collaboration/composer'

export const DEVICE_STATUS_LABELS: Record<string, string> = {
  online: '在线',
  busy: '忙碌',
  offline: '离线',
}

export const TERMINAL_UPGRADE_STATUSES = new Set(['success', 'error', 'skipped', 'busy'])
export const UPGRADE_STATE_CLEAR_DELAY_MS = 5000
export const UPGRADE_REFRESH_INTERVAL_MS = 3000

export function getBlockedModelSelectionMessage(
  reason: ModelCompatibilityDisabledReason | 'locked',
  model?: UnifiedModel | null
): string {
  const modelLabel = model?.displayName || model?.modelId || model?.name || '该模型'
  if (reason === 'locked') {
    return '当前任务的模型选择已锁定'
  }
  if (reason === 'missing_current_runtime_family') {
    return '当前对话缺少模型运行时信息，不能切换模型'
  }
  if (reason === 'missing_target_runtime_family') {
    return `${modelLabel} 缺少运行时信息，不能用于当前对话`
  }
  if (reason === 'unavailable') {
    return `${modelLabel} 当前不可用`
  }
  return `${modelLabel} 与当前对话的模型协议不兼容，请新建对话后使用该模型`
}

export function isTerminalDeviceUpgradeStatus(status: string): boolean {
  return TERMINAL_UPGRADE_STATUSES.has(status)
}

export function getUpgradeStatusMessage(payload: DeviceUpgradeStatusPayload): string {
  if (payload.message) return payload.message
  if (payload.status === 'success') return '升级完成，正在检查设备版本'
  if (payload.status === 'error') return payload.error ?? '升级失败'
  if (payload.status === 'busy') return '设备正在执行任务，空闲后再升级'
  if (payload.status === 'skipped') return '设备已是最新版本'
  return '设备升级中'
}

export function getNewChatModelSelection(user: User | null): ModelSelectionConfig | null {
  const selection = user?.preferences?.wework_new_chat_model_selection
  if (selection?.options?.reasoning !== 'persistent') return selection ?? null
  return { ...selection, options: withoutPersistentMode(selection.options) }
}

export function getRuntimeTaskChatScopeKey(address: RuntimeTaskAddress): string {
  return ['runtime', address.deviceId, address.taskId].join(':')
}

export function normalizeGuidanceError(error?: string | null) {
  if (error?.includes('Chat Shell')) return i18n.t('operation_errors.guidance_unsupported')
  if (error?.includes('Turn not found') || error?.includes('no active turn')) {
    return i18n.t('operation_errors.guidance_turn_ended')
  }
  if (error?.includes('Not connected') || error?.includes('连接未建立')) {
    return i18n.t('operation_errors.disconnected')
  }
  return i18n.t('operation_errors.guidance')
}

export function findFirstSelectableProject(
  projects: ProjectWithTasks[],
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectIds: Array<number | null | undefined>
): ProjectWithTasks | null {
  for (const projectId of projectIds) {
    if (!projectId) continue
    const project = findSelectableProject(projects, runtimeWork, projectId)
    if (project) return project
  }
  return null
}

export function getProjectChatScopeKey({
  currentRuntimeTask,
  standaloneChatKey,
}: {
  currentRuntimeTask: RuntimeTaskAddress | null
  standaloneChatKey: number
}): string {
  if (currentRuntimeTask) {
    return getRuntimeTaskChatScopeKey(currentRuntimeTask)
  }
  return `blank:${standaloneChatKey}`
}

export function hasComposerAttachments({
  attachments,
  uploadingFiles,
  errors,
}: MultiAttachmentUploadState) {
  return attachments.length > 0 || uploadingFiles.size > 0 || errors.size > 0
}

/** Whether the new-task composer holds text or attachments that have not been sent. */
export function hasBlankComposerContent(
  standaloneChatKey: number,
  draftStore: ScopedDraftStore,
  attachmentModel: ReturnType<typeof useWorkbenchAttachments>['model']
): boolean {
  const scope = getProjectChatScopeKey({ currentRuntimeTask: null, standaloneChatKey })
  return (
    Boolean(draftStore.read(scope).value) ||
    hasComposerAttachments(attachmentModel.getScopeSnapshot(scope))
  )
}

export function getModelSelectionScopeKey({
  userId,
  currentProjectId,
  currentRuntimeTask,
  standaloneChatKey,
}: {
  userId: number
  currentProjectId: number | null
  currentRuntimeTask: RuntimeTaskAddress | null
  standaloneChatKey: number
}): string {
  if (currentRuntimeTask) {
    return `user:${userId}:${getRuntimeTaskChatScopeKey(currentRuntimeTask)}`
  }
  return currentProjectId === null
    ? `user:${userId}:new-task:standalone:${standaloneChatKey}`
    : `user:${userId}:new-task:project:${currentProjectId}:${standaloneChatKey}`
}
