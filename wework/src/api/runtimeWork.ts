import {
  runtimeRequestParams,
  runtimeTaskCreateParams,
  supervisorRequestParams,
} from './runtimeRequest'
import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
} from '@/api/runtimeMessageSequence'
import type { RuntimeTaskArchiveRequest } from '../../../packages/chat-core/src/runtime-management-types'
import { createRuntimeConversationApi } from '@wegent/chat-core/runtime-conversation-api'
import { readRuntimeTranscript } from '@wegent/chat-core'
import type { LocalRuntimeSidebarOptions } from '@/lib/local-runtime-sidebar-identity'
import type {
  ArchivedConversationsListRequest,
  ArchivedConversationsListResponse,
  DeleteDeviceWorkspaceRequest,
  DeleteDeviceWorkspaceResponse,
  DeviceWorkspaceResponse,
  DeviceWorkspacePrepareRequest,
  DeviceWorkspacePrepareResponse,
  DeviceWorkspaceUpsert,
  RuntimeGlobalIMNotificationUpdateRequest,
  RuntimeIMNotificationPresenceResponse,
  RuntimeIMNotificationPresenceUpdateRequest,
  RuntimeModelPrepareRequest,
  RuntimeRollbackRequest,
  RuntimeGoalClearRequest,
  RuntimeGoalClearResponse,
  RuntimeGoalSetRequest,
  RuntimeGoalSetResponse,
  RuntimeSupervisorClearRequest,
  RuntimeSupervisorGetRequest,
  RuntimeSupervisorResolveRequest,
  RuntimeSupervisorResponse,
  RuntimeSupervisorRunNowRequest,
  RuntimeSupervisorSetRequest,
  RuntimeHandoffRetryRequest,
  RuntimeHandoffSegmentsResponse,
  RuntimeIMNotificationSettingsResponse,
  RuntimeArchiveProjectConversationsRequest,
  RuntimeArchivedConversationBulkRequest,
  RuntimeArchivedConversationBulkResponse,
  RuntimeArchivedConversationCleanupResponse,
  RuntimeCompactRequest,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeTaskArchiveResponse,
  RuntimeTaskCancelResponse,
  RuntimeTaskCreateRequest,
  RuntimeTaskMaterializeResponse,
  RuntimeTaskForkRequest,
  RuntimeTaskForkResponse,
  RuntimeTaskQueueReorderRequest,
  RuntimeTaskQueueReorderResponse,
  RuntimeTaskRenameRequest,
  RuntimeSettings,
  RuntimeTaskIMNotificationSubscriptionRequest,
  RuntimeTaskIMNotificationSubscriptionResponse,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
  RuntimeTranscriptSearchRequest,
  RuntimeTranscriptSearchResponse,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  RuntimeWorkspaceSearchRequest,
  RuntimeWorkspaceSearchResponse,
  RuntimeWorkspaceOpenRequest,
  RuntimeWorkspaceOpenResponse,
  RuntimeLocalProjectUpsertRequest,
  RuntimeLocalProjectUpsertResponse,
  RuntimeWorkspaceRemoveRequest,
  RuntimeWorkspaceRenameRequest,
  RuntimeProjectAppearanceRequest,
  RuntimeProjectActivateRequest,
  RuntimeProjectPinRequest,
  RuntimeProjectReorderRequest,
  RuntimeRemoteProjectsSyncRequest,
  RuntimeProjectTaskReorderRequest,
  RuntimeSidebarMutationResponse,
  RuntimeTaskPinRequest,
  RuntimeWorktreeCapabilitiesRequest,
  RuntimeWorktreeCapabilitiesResponse,
  RuntimeWorktreeDeleteRequest,
  RuntimeWorktreeListResponse,
  RuntimeWorktreeMutationResponse,
  RuntimeWorktreePreflightRequest,
  RuntimeWorktreePreflightResponse,
  RuntimeWorktreePrepareRequest,
  RuntimeWorktreeSettings,
  RuntimeWorktreeSettingsPatch,
} from '@/types/api'
import type { HttpClient, HttpRequestOptions } from './http'
import type { KeybindingOverride } from '@/lib/keybindings'

export const REMOTE_TEAM_BACKEND_UNSUPPORTED = 'REMOTE_TEAM_BACKEND_UNSUPPORTED'

export interface HandoffSegmentReadOptions {
  activeOnly?: boolean
  segmentSeqs?: readonly number[]
}

export interface ArchiveReadOptions {
  forceRefresh?: boolean
  awaitCloud?: boolean
}

export interface ArchiveReadResult extends ArchivedConversationsListResponse {
  cloudStatus?: 'loading' | 'failed'
}

export interface RuntimeWorkListRequestOptions extends Pick<HttpRequestOptions, 'signal'> {
  /** Reconcile a user mutation independently of passive desktop probes. */
  priority?: 'foreground'
  preferCached?: boolean
  /** Read unresolved interactions across project/sidebar visibility filters. */
  pendingOnly?: boolean
  deviceId?: string
  /** Preserve absent raw roots when verifying a runtime that advertises root editing. */
  requireExplicitProjectRoots?: boolean
}

export type ProjectRuntimeTaskSnapshot = Pick<
  RuntimeTaskSummary,
  | 'taskId'
  | 'snapshotRevision'
  | 'executionState'
  | 'updatedAt'
  | 'completedAt'
  | 'running'
  | 'continuable'
  | 'threadStatus'
  | 'turnStatus'
  | 'status'
  | 'queuePosition'
  | 'goalStatus'
  | 'goalExecutionStatus'
  | 'interactionStatus'
  | 'supervisorCompletionPending'
> & { lastTurnId?: string | null }

export function createProjectRuntimeTaskSnapshotReader(client: HttpClient) {
  return async (
    address: RuntimeTaskAddress & {
      projectSession: NonNullable<RuntimeTaskAddress['projectSession']>
    },
    options?: Pick<HttpRequestOptions, 'signal'>
  ): Promise<ProjectRuntimeTaskSnapshot | null> => {
    const {
      deviceId,
      taskId,
      projectSession: { projectId, issueId },
    } = address
    const request = { deviceId, taskId, projectSession: { projectId, issueId } }
    const response = await client.post<{ task: ProjectRuntimeTaskSnapshot | null }>(
      '/runtime-work/project-task-snapshot',
      request,
      options
    )
    return response.task
  }
}

export async function resolveSupervisorSuggestion(
  api: Pick<ReturnType<typeof createRuntimeWorkApi>, 'resolveRuntimeSupervisor'>,
  address: RuntimeTaskAddress,
  suggestionId: string,
  status: 'accepted' | 'dismissed'
): Promise<void> {
  // Older executors silently ignore a send flag on an ordinary "accepted" resolution.
  const response = await api.resolveRuntimeSupervisor({
    address,
    suggestionId,
    ...(status === 'accepted'
      ? {
          status: 'accept_and_send' as const,
          clientUserMessageId: `supervisor-accept-${suggestionId}`,
        }
      : { status }),
  })
  if (response.accepted !== true) {
    throw Object.assign(new Error(response.error || 'Supervisor resolution failed'), {
      code: response.code,
    })
  }
  if (status === 'accepted' && response.sendReceipt?.accepted !== true) {
    throw Object.assign(new Error('Supervisor delivery is unconfirmed'), {
      code: 'command_recovery_required',
    })
  }
}

export function createRuntimeWorkApi(client: HttpClient) {
  const conversation = createRuntimeConversationApi(client)
  const remoteSend =
    (send: typeof conversation.sendRuntimeMessage) =>
    (data: RuntimeSendRequest): Promise<RuntimeSendResponse> =>
      data.handoffTarget
        ? Promise.resolve({
            accepted: false,
            taskId: data.address.taskId,
            code: 'remote_control_disabled',
          })
        : send(data)
  const requireBackendSidebarTarget = (options?: LocalRuntimeSidebarOptions) => {
    if (options?.localSidebarIdentity) throw new Error('local-sidebar-ipc-required')
  }
  return {
    ...conversation,
    createRuntimeTask(data: RuntimeTaskCreateRequest, beforeDispatch?: () => Promise<void>) {
      return conversation.createRuntimeTask(runtimeTaskCreateParams(data), beforeDispatch)
    },
    sendRuntimeMessage: remoteSend(conversation.sendRuntimeMessage),
    interruptAndSendRuntimeMessage: remoteSend(conversation.interruptAndSendRuntimeMessage),
    prepareRuntimeModel(data: RuntimeModelPrepareRequest): Promise<boolean> {
      void data
      return Promise.resolve(true)
    },
    getKeybindings(): Promise<{ keybindings: KeybindingOverride[] }> {
      return client.get('/runtime-work/keybindings')
    },
    getRuntimeSettings(): Promise<RuntimeSettings> {
      return client.get('/runtime-work/settings')
    },
    updateRuntimeSettings(data: Partial<RuntimeSettings>): Promise<RuntimeSettings> {
      return client.put('/runtime-work/settings', data)
    },
    updateKeybindings(data: {
      keybindings: KeybindingOverride[]
    }): Promise<{ keybindings: KeybindingOverride[] }> {
      return client.put('/runtime-work/keybindings', data)
    },
    upsertDeviceWorkspace(data: DeviceWorkspaceUpsert): Promise<DeviceWorkspaceResponse> {
      return client.post('/runtime-work/device-workspaces', data)
    },
    prepareDeviceWorkspace(
      data: DeviceWorkspacePrepareRequest
    ): Promise<DeviceWorkspacePrepareResponse> {
      return client.post('/runtime-work/device-workspaces/prepare', data)
    },
    deleteDeviceWorkspace(
      data: DeleteDeviceWorkspaceRequest
    ): Promise<DeleteDeviceWorkspaceResponse> {
      const params = new URLSearchParams({
        project_id: String(data.projectId),
        device_id: data.deviceId,
        workspace_path: data.workspacePath,
      })
      return client.delete(`/runtime-work/device-workspaces?${params.toString()}`)
    },
    getRuntimeTranscript(
      request: RuntimeTranscriptRequest,
      options?: Pick<HttpRequestOptions, 'signal'>
    ): Promise<RuntimeTranscriptResponse> {
      return readRuntimeTranscript(
        runtimeRequestParams({ ...request }),
        (query, signal) =>
          signal
            ? client.post('/runtime-work/transcript', query, { signal })
            : client.post('/runtime-work/transcript', query),
        options
      )
    },
    searchRuntimeTranscript(
      request: RuntimeTranscriptSearchRequest
    ): Promise<RuntimeTranscriptSearchResponse> {
      return client.post('/runtime-work/transcript/search', runtimeRequestParams({ ...request }))
    },
    searchRuntimeWork(data: RuntimeWorkSearchRequest): Promise<RuntimeWorkSearchResponse> {
      return client.post('/runtime-work/search', data)
    },
    searchRuntimeWorkspace(
      data: RuntimeWorkspaceSearchRequest
    ): Promise<RuntimeWorkspaceSearchResponse> {
      return client.post('/runtime-work/workspace/search', data)
    },
    rollbackRuntimeTask(data: RuntimeRollbackRequest): Promise<RuntimeSendResponse> {
      return Promise.resolve({
        accepted: false,
        taskId: data.address.taskId,
        code: 'remote_control_disabled',
      })
    },
    compactRuntimeTask(data: RuntimeCompactRequest): Promise<RuntimeSendResponse> {
      void data
      return Promise.reject(new Error('上下文压缩只支持本机 Wework App'))
    },
    controlRuntimeMessageSequence(
      data: RuntimeMessageSequenceRequest
    ): Promise<RuntimeMessageSequenceResult> {
      return client.post('/runtime-work/sequence', data)
    },
    setRuntimeGoal(data: RuntimeGoalSetRequest): Promise<RuntimeGoalSetResponse> {
      return client.post('/runtime-work/goal/set', data)
    },
    clearRuntimeGoal(data: RuntimeGoalClearRequest): Promise<RuntimeGoalClearResponse> {
      return client.post('/runtime-work/goal/clear', data)
    },
    getRuntimeSupervisor(data: RuntimeSupervisorGetRequest): Promise<RuntimeSupervisorResponse> {
      return client.post('/runtime-work/supervisor/get', data)
    },
    setRuntimeSupervisor(
      data: RuntimeSupervisorSetRequest,
      verifyTarget?: (deviceId: string) => Promise<void>
    ): Promise<RuntimeSupervisorResponse> {
      if (verifyTarget) throw new Error('Supervisor control requires a local device')
      return client.post('/runtime-work/supervisor/set', supervisorRequestParams(data))
    },
    clearRuntimeSupervisor(
      data: RuntimeSupervisorClearRequest
    ): Promise<RuntimeSupervisorResponse> {
      return client.post('/runtime-work/supervisor/clear', data)
    },
    runRuntimeSupervisorNow(
      data: RuntimeSupervisorRunNowRequest,
      verifyTarget?: (deviceId: string) => Promise<void>
    ): Promise<RuntimeSupervisorResponse> {
      if (verifyTarget) throw new Error('Supervisor control requires a local device')
      return client.post('/runtime-work/supervisor/run-now', data)
    },
    resolveRuntimeSupervisor(
      data: RuntimeSupervisorResolveRequest
    ): Promise<RuntimeSupervisorResponse> {
      return client.post('/runtime-work/supervisor/resolve', data)
    },
    listHandoffSegments(
      address: RuntimeTaskAddress,
      options?: HandoffSegmentReadOptions
    ): Promise<RuntimeHandoffSegmentsResponse> {
      void options
      return Promise.resolve({
        success: true,
        taskId: address.taskId,
        activeSegmentId: null,
        segments: [],
      })
    },
    retryHandoffSegment(data: RuntimeHandoffRetryRequest): Promise<RuntimeSendResponse> {
      return Promise.resolve({
        accepted: false,
        taskId: data.address.taskId,
        code: 'remote_control_disabled',
      })
    },
    openRuntimeWorkspace(data: RuntimeWorkspaceOpenRequest): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/open', data)
    },
    upsertLocalRuntimeProject(
      data: RuntimeLocalProjectUpsertRequest
    ): Promise<RuntimeLocalProjectUpsertResponse> {
      return client.post('/runtime-work/projects/local', data)
    },
    renameRuntimeWorkspace(
      data: RuntimeWorkspaceRenameRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/rename', data)
    },
    removeRuntimeWorkspace(
      data: RuntimeWorkspaceRemoveRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/remove', data)
    },
    reorderRuntimeProjects(
      data: RuntimeProjectReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/reorder', data)
    },
    setRuntimeProjectPinned(
      data: RuntimeProjectPinRequest,
      options?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      requireBackendSidebarTarget(options)
      return client.post('/runtime-work/sidebar/projects/pin', data)
    },
    setRuntimeProjectAppearance(
      data: RuntimeProjectAppearanceRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/appearance', data)
    },
    syncRuntimeRemoteProjects(
      data: RuntimeRemoteProjectsSyncRequest,
      options?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      requireBackendSidebarTarget(options)
      return client.post('/runtime-work/sidebar/projects/sync-remote', data)
    },
    activateRuntimeProject(
      data: RuntimeProjectActivateRequest,
      options?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      requireBackendSidebarTarget(options)
      return client.post('/runtime-work/sidebar/projects/activate', data)
    },
    reorderRuntimeProjectTasks(
      data: RuntimeProjectTaskReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/tasks/reorder', data)
    },
    setRuntimeTaskPinned(data: RuntimeTaskPinRequest): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/tasks/pin', data)
    },
    getWorktreeCapabilities(
      data: RuntimeWorktreeCapabilitiesRequest
    ): Promise<RuntimeWorktreeCapabilitiesResponse> {
      return client.post('/runtime-work/worktrees/capabilities', data)
    },
    preflightWorktree(
      data: RuntimeWorktreePreflightRequest
    ): Promise<RuntimeWorktreePreflightResponse> {
      return client.post('/runtime-work/worktrees/preflight', data)
    },
    getWorktreeSettings(data: { deviceId: string }): Promise<RuntimeWorktreeSettings> {
      return client.post('/runtime-work/worktrees/settings', data)
    },
    updateWorktreeSettings(data: RuntimeWorktreeSettingsPatch): Promise<RuntimeWorktreeSettings> {
      return client.put('/runtime-work/worktrees/settings', data)
    },
    listWorktrees(data: { deviceId: string }): Promise<RuntimeWorktreeListResponse> {
      return client.post('/runtime-work/worktrees/list', data)
    },
    prepareWorktree(data: RuntimeWorktreePrepareRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/prepare', data)
    },
    deleteWorktree(data: RuntimeWorktreeDeleteRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/delete', data)
    },
    restoreWorktree(data: RuntimeWorktreeDeleteRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/restore', data)
    },
    getImNotificationSettings(): Promise<RuntimeIMNotificationSettingsResponse> {
      return client.get('/runtime-work/im-notifications')
    },
    updateGlobalImNotification(
      data: RuntimeGlobalIMNotificationUpdateRequest,
      signal?: AbortSignal
    ): Promise<RuntimeIMNotificationSettingsResponse> {
      return client.put('/runtime-work/im-notifications/global', data, { signal })
    },
    updateImNotificationPresence(
      data: RuntimeIMNotificationPresenceUpdateRequest
    ): Promise<RuntimeIMNotificationPresenceResponse> {
      return client.put('/runtime-work/im-notifications/presence', data)
    },
    subscribeRuntimeTaskNotifications(
      data: RuntimeTaskIMNotificationSubscriptionRequest
    ): Promise<RuntimeTaskIMNotificationSubscriptionResponse> {
      return client.put('/runtime-work/im-notifications/runtime-task', data)
    },
    unsubscribeRuntimeTaskNotifications(
      address: RuntimeTaskAddress
    ): Promise<RuntimeTaskIMNotificationSubscriptionResponse> {
      return client.post('/runtime-work/im-notifications/runtime-task/unsubscribe', address)
    },
    archiveRuntimeTask(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archive', address)
    },
    renameRuntimeTask(data: RuntimeTaskRenameRequest): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/rename', data)
    },
    listArchivedConversations(
      data: ArchivedConversationsListRequest = {},
      options?: ArchiveReadOptions
    ): Promise<ArchiveReadResult> {
      // Direct transports already await fresh results. Only the hybrid service caches cloud rows.
      void options
      return client.post('/runtime-work/archived-conversations/list', data)
    },
    async archiveConversation(
      address: RuntimeTaskArchiveRequest
    ): Promise<RuntimeTaskArchiveResponse> {
      const receipt = await client.post<RuntimeTaskArchiveResponse>(
        '/runtime-work/archived-conversations/archive',
        address
      )
      return { ...receipt, source: 'cloud' }
    },
    archiveProjectConversations(
      data: RuntimeArchiveProjectConversationsRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/archive-project', data)
    },
    archiveAllConversations(): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/archive-all', {})
    },
    unarchiveConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archived-conversations/unarchive', address)
    },
    deleteArchivedConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archived-conversations/delete', address)
    },
    deleteArchivedConversationsBulk(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/delete-bulk', data)
    },
    previewArchivedConversationCleanup(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationCleanupResponse> {
      return client.post('/runtime-work/archived-conversations/cleanup-preview', data)
    },
    cleanupArchivedConversations(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationCleanupResponse> {
      return client.post('/runtime-work/archived-conversations/cleanup', data)
    },
    forceStartRuntimeTask(address: RuntimeTaskAddress): Promise<RuntimeTaskCancelResponse> {
      return client.post('/runtime-work/force-start', address)
    },
    reorderQueuedRuntimeTask(
      data: RuntimeTaskQueueReorderRequest
    ): Promise<RuntimeTaskQueueReorderResponse> {
      return client.post('/runtime-work/queue/reorder', data)
    },
    materializeRuntimeTask(
      data: RuntimeTaskCreateRequest
    ): Promise<RuntimeTaskMaterializeResponse> {
      return client.post('/runtime-work/materialize', runtimeTaskCreateParams(data))
    },
    forkRuntimeTask(data: RuntimeTaskForkRequest): Promise<RuntimeTaskForkResponse> {
      return client.post('/runtime-work/fork', data)
    },
  }
}
