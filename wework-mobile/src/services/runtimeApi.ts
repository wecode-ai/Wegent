import type { PendingTransport } from './pendingAssignment'
import { abortableRuntimeRead } from '../../../wework/src/features/workbench/runtimeConversationReadCancellation'
import {
  assertDeviceCommandSucceeded,
  browseProjectDirectory,
  readRecordedAttachment,
} from './mobileRemoteFiles'
import { assertRemoteAttachments, remoteMessages } from './remoteMessages'
import { notificationTask } from './taskNotificationLookup'
import type { WorkspaceChangeSummary } from '@/types/workspaceGit'
import { gitRelativePath } from '@/domain/mobileWorkspaceGit'
import type {
  AssistantConfigurationProposal,
  AssistantDefinitionInput,
  PersonalAssistantAccount,
  PersonalStandInSettings,
} from '@/domain/mobileAssistant'
import { adaptRuntimeWorkListResponse } from '@/domain/runtimeWorkAdapter'
import type { RuntimeTaskSummary, TranscriptPageOptions } from '@/types/runtime'
import type {
  RuntimeLocalProjectUpsertRequest,
  RuntimeLocalProjectUpsertResponse,
  RuntimeWorkspaceRenameRequest,
  RuntimeWorkspaceRemoveRequest,
  RuntimeProjectPinRequest,
  ArchivedConversationsListRequest,
  ArchivedConversationsListResponse,
  RuntimeTaskArchiveRequest,
} from '../../../packages/chat-core/src/runtime-management-types'
import type { RuntimeSessionConfig } from './backendConfig'
import { listWorkspaceBranches } from '../../../packages/chat-core/src/workspace-branches'
import type {
  RuntimeWorktreeCapabilitiesRequest,
  RuntimeWorktreeCapabilitiesResponse,
  RuntimeWorktreePreflightRequest,
} from '../../../packages/chat-core/src/worktree-types'
import type {
  RuntimeWorktreeDeleteRequest,
  RuntimeWorktreeMutationResponse,
} from '@/types/runtimeWorktree'
import { requestUserInputResponseText } from '../../../packages/chat-core/src/runtime-user-input'
import type { RuntimeGuidanceResponse } from '../../../packages/chat-core/src/runtime-task-api-types'
import { loadRuntimeFileChangesDiff } from '../../../packages/chat-core/src/runtime-file-changes'
import type { TurnFileChangesSummary } from '../../../packages/chat-core/src/runtime'
import type { RuntimeTranscriptResponse as CoreTranscript } from '../../../packages/chat-core/src/runtime'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { watchRequestIdleTime, type RequestTimeout } from './httpIdleTimeout'
import {
  readMobileRuntimeTranscript,
  TRANSCRIPT_ACK_TIMEOUT_MS,
  TRANSCRIPT_PAGE_SIZE,
  TRANSCRIPT_TIMEOUT_MS,
} from './mobileTranscriptTransfer'
import { readMobileSubagentTranscript } from './mobileSubagentTranscript'
import { recordMobileDiagnostic } from './mobileDiagnostics'
import {
  MobileRequestNotSentError,
  MobileTransportError,
  RuntimeApiError,
  mobileAbortError,
  throwIfAborted,
} from './mobileAbort'
import type { RuntimeStream } from './runtimeStream'
import type { LocalRuntimeApi } from './localRuntimeApi'
import { isPhoneLocalDeviceId } from './localRuntime'
import { withPhoneLocalDevice } from '@/domain/withPhoneLocalDevice'
import { loadLocalComposerApps } from './localComposerCatalog'
import type { RuntimeComposerCatalogTarget } from '../../../packages/chat-core/src/runtime-composer-snapshot'
import type { RuntimeComposerApp } from '@/types/runtime'
import { base64 } from '@scure/base'
import type { RuntimeDeviceCommandResponse } from '@/types/runtimeCommand'
import {
  isWorkspacePathWithin,
  normalizeAbsoluteWorkspacePath,
  normalizeWorkspaceFileChunk,
  normalizeWorkspaceTextFile,
  normalizeWorkspaceTree,
  splitAbsoluteWorkspaceFilePath,
} from '../../../packages/chat-core/src/workspace-file-contract'
import type {
  WorkspaceFileChunkResponse,
  WorkspaceTextFileResponse,
  WorkspaceTreeResponse,
} from '../../../packages/chat-core/src/workspace-files'
import type { RuntimeWorkspaceSearchResponse } from '../../../packages/chat-core/src/runtime-workspace-search'
import {
  workspaceGitCommandOutput,
  workspaceGitDiffCommand,
  type WorkspaceGitSelection,
} from '../../../packages/chat-core/src/workspace-git'
import type {
  DeviceListResponse,
  RuntimeCreateRequest,
  RuntimeCreateResponse,
  RuntimeAttachment,
  RuntimeAttachmentInput,
  RuntimeInstalledPlugin,
  RuntimeInputDelivery,
  RuntimeUploadAsset,
  RuntimeSendOptions,
  RuntimeSendResponse,
  RuntimeTaskCancelResponse,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
  RuntimeSidebarMutationResponse,
  RuntimeTaskRenameRequest,
  RuntimeTaskArchiveResponse,
  RuntimeTranscriptResponse,
  RuntimeWorktreePreflightResponse,
  RuntimeWorkspaceOpenResponse,
  ModelSelectionConfig,
  UnifiedModelListResponse,
  RunnerModel,
  RequestUserInputResponse,
} from '@/types/runtime'

export interface RuntimeProjectDirectoryEntry {
  name: string
  path: string
}

export type RuntimeProjectDirectoryBrowseResponse =
  | RuntimeProjectDirectoryListing
  | {
      path: null
      homePath: null
      rootPaths: string[]
      homeError: { code: string; message: string }
    }

export interface RuntimeProjectDirectoryListing {
  homePath: string | null
  rootPaths?: string[]
  path: string
  parentPath: string | null
  entries: RuntimeProjectDirectoryEntry[]
  truncated: boolean
}

const TRANSCRIPT_ENDPOINT = '/runtime-work/transcript'

function remoteAccessDisabled(message: unknown) {
  return (
    message === 'Remote control is disabled for this app device' ||
    message === 'Remote task access is disabled on this computer or does not allow this operation'
  )
}

export { RuntimeApiError }

interface RuntimeFileUploadResult {
  body: string
  status: number
}

export interface RuntimeAttachmentDownload {
  filename?: string
  mimeType?: string
}

type RuntimeFileUploader = (input: {
  signal?: AbortSignal
  headers: Record<string, string>
  mimeType: string
  name: string
  uri: string
  url: string
}) => Promise<RuntimeFileUploadResult>

export class RuntimeApi {
  private readonly getAccessToken: () => string
  private backendGeneration = 0
  private backendIdentity: string | null = null
  private readonly requests = new Set<AbortController>()
  private readonly pluginCatalogs = new Map<
    string,
    {
      value?: RuntimeInstalledPlugin[]
      expiresAt: number
      pending?: Promise<RuntimeInstalledPlugin[]>
    }
  >()
  constructor(
    private config: RuntimeSessionConfig | null,
    private readonly uploadFile: RuntimeFileUploader = uploadRuntimeFile,
    getAccessToken: (() => string) | undefined = undefined,
    private readonly runtime?: Pick<RuntimeStream, 'executeCommand' | 'request'> &
      Partial<
        Pick<
          RuntimeStream,
          | 'getTranscript'
          | 'isAppDevice'
          | 'sameRuntimeDevice'
          | 'notifyAccessRevoked'
          | 'fileDeviceResolver'
          | 'projectChat'
        >
      >,
    private readonly local?: LocalRuntimeApi
  ) {
    this.getAccessToken = getAccessToken ?? (() => this.config?.accessToken ?? '')
  }

  updateBackend(config: RuntimeSessionConfig | null, userId = 0): void {
    const identity = config ? `${config.apiBaseUrl}\0${userId}` : null
    if (identity !== this.backendIdentity) {
      this.backendGeneration += 1
      this.backendIdentity = identity
      for (const controller of this.requests) controller.abort()
      this.requests.clear()
      this.clearPluginCatalogs()
    }
    this.config = config
  }

  captureBackendGuard() {
    const generation = this.backendGeneration
    return () => this.assertBackendGeneration(generation)
  }

  private assertBackendGeneration(generation: number): void {
    if (generation !== this.backendGeneration) throw new Error('Wegent 账号已变化，请重新操作')
  }

  private requireBackend(): RuntimeSessionConfig {
    if (!this.config) throw new MobileRequestNotSentError('请先登录 Wegent 以使用云端功能')
    return this.config
  }

  projectChat() {
    this.requireBackend()
    if (!this.runtime?.projectChat) throw new Error('当前项目讨论暂不可用')
    return this.runtime.projectChat()
  }

  collaborationTransport(): PendingTransport {
    const checkAccount = this.captureBackendGuard()
    const request = async <T>(endpoint: string, init: RequestInit) => {
      checkAccount()
      return this.request<T>(endpoint, init, init.signal ? 'abortable' : undefined)
    }
    return {
      get: (path, options) => request(path, options ?? {}),
      post: (path, input) => request(path, { method: 'POST', body: JSON.stringify(input) }),
      put: (path, input, signal) =>
        request(path, { method: 'PUT', body: JSON.stringify(input), signal }),
      patch: (path, input) => request(path, { method: 'PATCH', body: JSON.stringify(input) }),
      delete: (path, input) => request(path, { method: 'DELETE', body: JSON.stringify(input) }),
    }
  }

  async testConnection(): Promise<void> {
    await this.request<DeviceListResponse>('/devices')
  }

  async listDevices(): Promise<DeviceListResponse> {
    if (!this.config) return { items: withPhoneLocalDevice([], this.local?.runtime.device()) }
    const generation = this.backendGeneration
    try {
      const response = await this.request<DeviceListResponse>('/devices')
      return {
        ...response,
        items: withPhoneLocalDevice(response.items, this.local?.runtime.device()),
      }
    } catch (error) {
      this.assertBackendGeneration(generation)
      const localDevice = this.local?.runtime.device()
      if (!localDevice) throw error
      return {
        items: [localDevice],
        error: `远程设备不可用：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  listModels(): Promise<UnifiedModelListResponse> {
    if (!this.config) return Promise.resolve({ data: [] })
    return this.request(
      '/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework'
    )
  }

  async listNativeModels(
    deviceRecordId: number,
    deviceId?: string
  ): Promise<import('./localRuntimeApi').DeviceModelList> {
    if (this.local?.runtime.ownsDevice(deviceId)) return this.local.listModels()
    // Scope before the server refreshes online runners, as in PC Wework.
    const rows = await this.request<
      { id: string; models: RunnerModel[]; catalog_error?: string | null }[]
    >(`/v1/resources/execution-environments?device_id=${deviceRecordId}`).catch(error => {
      if (error instanceof RuntimeApiError && error.status === 404)
        throw new RuntimeApiError('设备已不可用，请刷新设备列表', error.status, error.detail)
      throw error
    })
    const row = rows.find(candidate => candidate.id === String(deviceRecordId))
    if (!row) throw new Error('设备已不可用，请刷新设备列表')
    if (!Array.isArray(row.models)) throw new Error('设备返回了无效的模型目录')
    return { models: row.models, catalog_error: row.catalog_error }
  }

  getWorktreeCapabilities(
    input: RuntimeWorktreeCapabilitiesRequest
  ): Promise<RuntimeWorktreeCapabilitiesResponse> {
    if (this.local?.runtime.ownsDevice(input.deviceId))
      return this.local.runtime.request('runtime.worktrees.capabilities', { ...input })
    return this.request('/runtime-work/worktrees/capabilities', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  preflightWorkspace(
    input: RuntimeWorktreePreflightRequest
  ): Promise<RuntimeWorktreePreflightResponse> {
    if (this.local?.runtime.ownsDevice(input.deviceId))
      return this.local.runtime.request('runtime.worktrees.preflight', { ...input })
    return this.request('/runtime-work/worktrees/preflight', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  createConversation(data: RuntimeCreateRequest): Promise<RuntimeCreateResponse> {
    if (this.local?.runtime.ownsDevice(data.deviceId)) return this.local.createConversation(data)
    assertRemoteAttachments(data)
    return this.observeConsent(
      data,
      this.request<RuntimeCreateResponse>('/runtime-work/create', {
        method: 'POST',
        body: JSON.stringify(data),
      })
    )
  }

  async getHomeDirectory(deviceId: string): Promise<string> {
    const response = await this.executeDeviceCommand(deviceId, {
      commandKey: 'home_dir',
      timeoutSeconds: 10,
    })
    if (!response.success) {
      throw new Error(response.error || response.stderr || '无法读取设备主目录')
    }
    if (typeof response.stdout !== 'string' || !response.stdout.trim()) {
      throw new Error('设备返回了无效的主目录')
    }
    return response.stdout.trim()
  }

  async createDirectory(deviceId: string, path: string): Promise<void> {
    const normalizedPath = path.trim()
    if (!normalizedPath) throw new Error('目录路径不能为空')
    const response = await this.executeDeviceCommand(deviceId, {
      commandKey: 'mkdir_p',
      args: [normalizedPath],
      timeoutSeconds: 15,
    })
    if (!response.success) {
      throw new Error(response.error || response.stderr || '无法创建会话目录')
    }
  }

  async listWorkspaceDirectory(
    deviceId: string,
    path: string,
    root = path,
    taskId?: string
  ): Promise<WorkspaceTreeResponse> {
    const normalizedPath = normalizeAbsoluteWorkspacePath(path, 'Workspace path must be absolute')
    const response = await this.readWorkspaceCommand(deviceId, root, taskId, {
      commandKey: 'workspace_tree',
      path: normalizedPath,
      timeoutSeconds: 15,
      maxOutputBytes: 512 * 1024,
    })
    assertDeviceCommandSucceeded(response, '无法读取设备目录')
    return normalizeWorkspaceTree(response.stdout, normalizedPath)
  }

  getWorkspaceGitBranch(
    deviceId: string,
    path: string,
    signal?: AbortSignal,
    taskId?: string
  ): Promise<string> {
    return this.readWorkspaceGitCommand(deviceId, path, 'git_branch', { signal, taskId }).then(
      result => workspaceGitCommandOutput(result, 'git_branch')
    )
  }

  listWorkspaceGitBranches(deviceId: string, path: string): Promise<string[]> {
    return listWorkspaceBranches(input => this.preflightWorkspace(input), {
      deviceId,
      sourcePath: path,
    })
  }

  async getWorkspaceGitSummary(
    deviceId: string,
    path: string,
    selection: WorkspaceGitSelection,
    signal?: AbortSignal,
    taskId?: string
  ): Promise<WorkspaceChangeSummary[]> {
    const { commandKey } = workspaceGitDiffCommand(selection)
    const result = await this.readWorkspaceGitCommand(deviceId, path, commandKey, {
      signal,
      taskId,
      args: ['summary'],
    })
    assertDeviceCommandSucceeded(result, '无法读取更改')
    if (
      result.stdout_truncated ||
      result.exit_code ||
      !Array.isArray(result.stdout) ||
      !result.stdout.every((file): file is WorkspaceChangeSummary => {
        if (!file || typeof file !== 'object') return false
        const row = file as Partial<WorkspaceChangeSummary>
        return (
          typeof row.path === 'string' &&
          !!row.path &&
          (row.oldPath === undefined || typeof row.oldPath === 'string') &&
          Number.isSafeInteger(row.additions) &&
          Number.isSafeInteger(row.deletions) &&
          ['added', 'deleted', 'modified', 'renamed'].includes(row.status ?? '')
        )
      })
    )
      throw new Error('Invalid Git change summary')
    return result.stdout
  }

  async getWorkspaceGitDiff(
    deviceId: string,
    path: string,
    selection: WorkspaceGitSelection,
    signal?: AbortSignal,
    taskId?: string,
    file?: string,
    oldPath?: string
  ): Promise<string> {
    const { commandKey } = workspaceGitDiffCommand(selection)
    const relative = (name: string) =>
      gitRelativePath(normalizeAbsoluteWorkspacePath(path, 'Workspace path must be absolute'), name)
    const args =
      file === undefined ? undefined : ['file', relative(file), relative(oldPath ?? file)]
    const parts: string[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page: RuntimeDeviceCommandResponse & { diffCursor?: string } =
        await this.readWorkspaceGitCommand(deviceId, path, commandKey, {
          signal,
          taskId,
          args: cursor && args ? [...args, cursor] : args,
        })
      if (
        !args ||
        (!cursor && !page.diffCursor) ||
        !page.success ||
        page.stdout_truncated ||
        page.exit_code
      )
        return workspaceGitCommandOutput(page, commandKey)
      if (typeof page.stdout !== 'string' || !page.stdout) throw new Error('Invalid Git diff page')
      parts.push(page.stdout)
      cursor = page.diffCursor
      if (cursor && (seen.has(cursor) || seen.size >= 200))
        throw new Error('Invalid Git diff cursor')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return parts.join('').trim()
  }

  private async readWorkspaceGitCommand(
    deviceId: string,
    path: string,
    commandKey: string,
    options: { signal?: AbortSignal; taskId?: string; args?: string[] }
  ): Promise<RuntimeDeviceCommandResponse> {
    throwIfAborted(options.signal)
    if (!deviceId.trim()) throw new Error('Workspace target device is required')
    const normalizedPath = normalizeAbsoluteWorkspacePath(path, 'Workspace path must be absolute')
    if (!this.runtime) throw new Error('Runtime command connection is unavailable')
    const timeoutSeconds = commandKey === 'git_branch' ? 10 : 30
    const maxOutputBytes = commandKey === 'git_branch' ? 4096 : 5 * 1024 * 1024
    const args = options.args ? { args: options.args } : {}
    const response = this.runtime.isAppDevice?.(deviceId)
      ? await this.readWorkspaceCommand(deviceId, normalizedPath, options.taskId, {
          commandKey,
          path: normalizedPath,
          timeoutSeconds,
          maxOutputBytes,
          signal: options.signal,
          ...args,
        })
      : await this.runtime.executeCommand(
          deviceId,
          {
            command_key: commandKey,
            path: normalizedPath,
            timeout_seconds: timeoutSeconds,
            max_output_bytes: maxOutputBytes,
            ...args,
          },
          options.signal
        )
    throwIfAborted(options.signal)
    return response
  }

  async isWorkspaceGitRepository(
    deviceId: string,
    path: string,
    signal?: AbortSignal,
    taskId?: string
  ): Promise<boolean> {
    throwIfAborted(signal)
    if (!deviceId.trim()) throw new Error('Workspace target device is required')
    const normalizedPath = normalizeAbsoluteWorkspacePath(path, 'Workspace path must be absolute')
    if (!this.runtime) throw new Error('Runtime command connection is unavailable')
    const response = this.runtime.isAppDevice?.(deviceId)
      ? await this.readWorkspaceCommand(deviceId, normalizedPath, taskId, {
          commandKey: 'git_is_worktree',
          path: normalizedPath,
          args: [normalizedPath],
          timeoutSeconds: 10,
          maxOutputBytes: 4096,
          signal,
        })
      : await this.runtime.executeCommand(
          deviceId,
          {
            command_key: 'git_is_worktree',
            path: normalizedPath,
            args: [normalizedPath],
            timeout_seconds: 10,
            max_output_bytes: 4096,
          },
          signal
        )
    throwIfAborted(signal)
    if (response.stdout_truncated) throw new Error('Git repository probe was truncated')
    // PC uses this command's success + true output as its repository capability probe.
    return response.success && workspaceGitCommandOutput(response, 'git_is_worktree') === 'true'
  }

  async readWorkspaceTextFile(
    deviceId: string,
    filePath: string,
    workspaceRoot?: string,
    taskId?: string
  ): Promise<WorkspaceTextFileResponse> {
    const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(filePath)
    const response = await this.readWorkspaceCommand(
      deviceId,
      workspaceRoot ?? parentPath,
      taskId,
      {
        commandKey: 'workspace_read_text_file',
        path: parentPath,
        args: [fileName],
        timeoutSeconds: 15,
        maxOutputBytes: 2 * 1024 * 1024,
      }
    )
    assertDeviceCommandSucceeded(response, '无法读取设备文件')
    return normalizeWorkspaceTextFile(response.stdout, filePath)
  }

  resolveFileDeviceId(deviceId: string, selected?: string): string {
    if (isPhoneLocalDeviceId(deviceId)) return deviceId
    return this.fileDeviceResolver()(deviceId, selected)
  }

  fileDeviceResolver(): (id: string, selected?: string) => string {
    return this.runtime?.fileDeviceResolver?.() ?? (id => id)
  }

  async readWorkspaceFileChunk(
    deviceId: string,
    filePath: string,
    offset: number,
    workspaceRoot?: string,
    taskId?: string,
    signal?: AbortSignal,
    purpose: 'file' | 'visualization' = 'file'
  ): Promise<WorkspaceFileChunkResponse> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('文件偏移量必须是非负整数')
    }
    const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(filePath)
    const response = await this.readWorkspaceCommand(
      deviceId,
      workspaceRoot ?? parentPath,
      taskId,
      {
        commandKey: 'workspace_read_file_chunk',
        visualization: purpose === 'visualization',
        signal,
        path: parentPath,
        args: [fileName, String(offset)],
        timeoutSeconds: 30,
        maxOutputBytes: 2 * 1024 * 1024,
      }
    )
    assertDeviceCommandSucceeded(response, '无法读取设备文件')
    return normalizeWorkspaceFileChunk(response.stdout, filePath, offset)
  }

  async readTaskAttachmentFileChunk(
    deviceId: string,
    taskId: string,
    attachmentId: number,
    offset: number,
    attachmentPath?: string,
    signal?: AbortSignal
  ): Promise<WorkspaceFileChunkResponse> {
    try {
      return await readRecordedAttachment(
        (method, params, device) => {
          if (this.local?.runtime.ownsDevice(device))
            return this.local.runtime.request<RuntimeDeviceCommandResponse>(method, params)
          if (!this.runtime) throw new Error('当前无法连接到桌面设备')
          return this.runtime.request<RuntimeDeviceCommandResponse>(
            method,
            params,
            device,
            40_000,
            { signal, relayTimeoutSeconds: 30 }
          )
        },
        deviceId,
        taskId,
        attachmentId,
        offset,
        attachmentPath
      )
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause)
      if (text.includes('Unsupported workspace read')) {
        throw new Error('当前桌面端版本暂不支持远程查看本机附件，请更新桌面端后重试')
      }
      throw cause
    }
  }

  async searchWorkspaceEntries(
    deviceId: string,
    root: string,
    query: string,
    cancellationToken?: string,
    taskId?: string
  ): Promise<RuntimeWorkspaceSearchResponse> {
    const response = this.local?.runtime.ownsDevice(deviceId)
      ? await this.local.runtime.request<RuntimeWorkspaceSearchResponse>(
          'runtime.workspace.search',
          { deviceId, root, query, cancellationToken }
        )
      : this.runtime?.isAppDevice?.(deviceId)
        ? await this.runtime.request<RuntimeWorkspaceSearchResponse>(
            'runtime.workspace.read',
            { root, path: root, commandKey: 'search', query, cancellationToken, taskId },
            deviceId
          )
        : await this.request<RuntimeWorkspaceSearchResponse>('/runtime-work/workspace/search', {
            method: 'POST',
            body: JSON.stringify({ deviceId, root, query, cancellationToken }),
          })
    if (!isWorkspaceSearchResponse(response)) throw new Error('设备返回了无效的文件搜索结果')
    return response
  }

  readFileChangesDiff(
    summary: TurnFileChangesSummary | undefined,
    taskId?: string
  ): Promise<string> {
    return loadRuntimeFileChangesDiff(
      {
        executeCommand: (deviceId, input) =>
          this.readWorkspaceCommand(deviceId, input.path, taskId, {
            commandKey: input.command_key,
            path: input.path,
            args: input.args,
            timeoutSeconds: input.timeout_seconds,
            maxOutputBytes: input.max_output_bytes,
          }),
      },
      summary
    )
  }

  async downloadAttachment(
    id: number | { issueAttachmentId: string },
    destinationUri: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<RuntimeAttachmentDownload> {
    const issue = typeof id === 'object'
    if (
      issue ? !/^[A-Za-z0-9_-]+$/.test(id.issueAttachmentId) : !Number.isSafeInteger(id) || id <= 0
    )
      throw new Error('附件标识无效')
    const path = issue
      ? '/v1/loop-item-attachments/' + encodeURIComponent(id.issueAttachmentId) + '/content'
      : '/attachments/' + id + '/download'
    const generation = this.backendGeneration
    const result = await downloadRuntimeAttachment(
      this.requireBackend().apiBaseUrl + path,
      destinationUri,
      this.getAccessToken(),
      options.signal
    )
    this.assertBackendGeneration(generation)
    return result
  }

  private async observeConsent<T>(address: RuntimeTaskAddress, request: Promise<T>): Promise<T> {
    if (address.projectSession || address.issueExecution) return request
    const generation = this.backendGeneration
    const revoke = () => {
      if (generation === this.backendGeneration)
        this.runtime?.notifyAccessRevoked?.(address.deviceId)
    }
    try {
      const reply = await request
      if (
        reply &&
        typeof reply === 'object' &&
        (('code' in reply && reply.code === 'remote_control_disabled') ||
          ('errorCode' in reply && reply.errorCode === 'remote_control_disabled') ||
          ('error' in reply && remoteAccessDisabled(reply.error))) &&
        (('accepted' in reply && reply.accepted === false) ||
          ('success' in reply && reply.success === false))
      )
        revoke()
      return reply
    } catch (cause) {
      // The transcript gate uses 403. A later denial from the RPC gateway uses 502.
      if (
        cause instanceof RuntimeApiError &&
        (cause.status === 403 || cause.status === 502) &&
        remoteAccessDisabled(cause.message)
      )
        revoke()
      throw cause
    }
  }

  private readonly remoteMessages = remoteMessages((path, init) => this.request(path, init))

  sendMessage(
    address: RuntimeTaskAddress,
    message: string,
    clientUserMessageId: string,
    modelSelection: ModelSelectionConfig,
    options: RuntimeSendOptions = {}
  ): Promise<RuntimeSendResponse> {
    if (this.local?.runtime.ownsDevice(address.deviceId))
      return this.local.sendMessage(address, message, clientUserMessageId, modelSelection, options)
    return this.observeConsent(
      address,
      this.remoteMessages.sendMessage(
        address,
        message,
        clientUserMessageId,
        modelSelection,
        options
      )
    )
  }

  cancelTask(address: RuntimeTaskAddress): Promise<RuntimeTaskCancelResponse> {
    if (this.local?.runtime.ownsDevice(address.deviceId))
      return this.local.runtime.request('runtime.tasks.cancel', { ...address })
    return this.observeConsent(address, this.remoteMessages.cancelTask(address))
  }

  respondToUserInput(
    address: RuntimeTaskAddress,
    response: RequestUserInputResponse,
    delivery?: RuntimeInputDelivery,
    signal?: AbortSignal
  ): Promise<RuntimeSendResponse> {
    throwIfAborted(signal)
    if (this.local?.runtime.ownsDevice(address.deviceId))
      return this.local.respondToUserInput(address, response, delivery)
    if (isPhoneLocalDeviceId(address.deviceId)) throw new Error('本机执行环境尚未就绪')
    const data = {
      address,
      message: requestUserInputResponseText(response),
      requestUserInputResponse: response,
      ...delivery,
    }
    // The pending queue uses the same structured send as the desktop hybrid adapter.
    if (delivery && !this.runtime?.isAppDevice?.(address.deviceId))
      return this.requestRuntime(
        'runtime.tasks.send',
        { taskId: address.taskId, ...data },
        address.deviceId,
        signal
      )
    const messages = signal
      ? remoteMessages((path, init) => this.request(path, { ...init, signal }))
      : this.remoteMessages
    return this.observeConsent(address, messages.sendRuntimeMessage(data))
  }

  guideTask(
    address: RuntimeTaskAddress,
    message: string,
    clientGuidanceId: string,
    files: RuntimeAttachmentInput = {}
  ): Promise<RuntimeGuidanceResponse> {
    if (this.local?.runtime.ownsDevice(address.deviceId)) {
      const attachments = this.local.resolveAttachments(address.deviceId, files)
      return this.local.runtime.request('runtime.tasks.guidance', {
        address,
        message,
        clientGuidanceId,
        ...(attachments.length ? { attachments } : {}),
      })
    }
    return this.observeConsent(
      address,
      this.remoteMessages.guideTask(address, message, clientGuidanceId, files)
    )
  }

  async uploadAttachment(asset: RuntimeUploadAsset, deviceId?: string): Promise<RuntimeAttachment> {
    throwIfAborted(asset.signal)
    if (isPhoneLocalDeviceId(deviceId) && !this.local?.runtime.ownsDevice(deviceId))
      throw new Error('本机执行环境尚未就绪，请恢复或重新选择设备后添加附件')
    if (this.local?.runtime.ownsDevice(deviceId)) return this.local.uploadAttachment(asset)
    if (asset.size && asset.size > 100 * 1024 * 1024) {
      throw new Error('附件不能超过 100 MB')
    }
    const generation = this.backendGeneration
    const response = await this.uploadFile({
      ...(asset.signal && { signal: asset.signal }),
      url: `${this.requireBackend().apiBaseUrl}/attachments/upload`,
      uri: asset.uri,
      name: asset.name,
      mimeType: asset.mimeType,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.getAccessToken()}`,
      },
    })
    this.assertBackendGeneration(generation)
    const body = parseTextBody(response.body)
    if (response.status < 200 || response.status >= 300) {
      throw new RuntimeApiError(
        errorMessage(body) ?? `附件上传失败 (${response.status})`,
        response.status,
        body
      )
    }
    const attachment = body as {
      id: number
      filename: string
      file_size: number
      mime_type: string
    }
    return {
      id: attachment.id,
      filename: attachment.filename,
      fileSize: attachment.file_size,
      mimeType: attachment.mime_type,
    }
  }

  listInstalledPlugins(deviceId?: string): Promise<RuntimeInstalledPlugin[]> {
    if (isPhoneLocalDeviceId(deviceId)) throw new Error('本机插件目录必须从手机执行环境读取')
    const key = deviceId ?? ''
    const cached = this.pluginCatalogs.get(key)
    if (cached?.value && cached.expiresAt > Date.now()) return Promise.resolve(cached.value)
    if (cached?.pending) return cached.pending
    const entry: NonNullable<typeof cached> = { expiresAt: 0 }
    this.pluginCatalogs.set(key, entry)
    const query = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : ''
    entry.pending = this.request<{ items: RuntimeInstalledPlugin[] }>(`/plugins/installed${query}`)
      .then(response => {
        entry.value = response.items
        // PC Wework uses the same 30-second composer inventory freshness window.
        entry.expiresAt = Date.now() + 30_000
        return response.items
      })
      .finally(() => {
        entry.pending = undefined
      })
    return entry.pending
  }

  clearPluginCatalogs(): void {
    this.pluginCatalogs.clear()
  }

  async listLocalComposerApps(target: RuntimeComposerCatalogTarget): Promise<RuntimeComposerApp[]> {
    if (!this.local?.runtime.ownsDevice(target.deviceId)) throw new Error('本机执行环境尚未就绪')
    const labels: Record<string, string> = {
      'workbench.plugins_source_personal_share': '个人分享',
      'workbench.plugins_source_wegent_official': 'Wegent 官方',
      'workbench.plugins_source_openai_official': 'OpenAI 官方',
    }
    return loadLocalComposerApps({
      runtime: this.local.runtime,
      target,
      translate: key => labels[key] ?? key,
      resolveAsset: path => this.localPluginAsset(target.deviceId, path),
    })
  }

  private async localPluginAsset(deviceId: string, path: string): Promise<string> {
    if (/^(https?:|data:)/i.test(path)) return path
    const chunks: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const chunk = await this.readWorkspaceFileChunk(deviceId, path, offset)
      const bytes = base64.decode(chunk.contentBase64)
      chunks.push(bytes)
      offset += bytes.length
      if (chunk.eof) break
      if (!bytes.length) throw new Error('插件图标读取未取得进展')
    }
    const content = new Uint8Array(offset)
    offset = 0
    for (const bytes of chunks) {
      content.set(bytes, offset)
      offset += bytes.length
    }
    const types: Record<string, string> = {
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
    }
    const mime = types[path.split('.').at(-1)?.toLowerCase() ?? '']
    if (!mime) throw new Error('插件图标格式不受支持')
    return `data:${mime};base64,${base64.encode(content)}`
  }

  openWorkspace(input: {
    deviceId: string
    workspacePath: string
  }): Promise<RuntimeWorkspaceOpenResponse> {
    if (this.local?.runtime.ownsDevice(input.deviceId))
      return this.local.runtime.request('runtime.workspaces.open', {
        ...input,
        runtime: 'codex',
        action: 'create',
      })
    return this.request('/runtime-work/workspaces/open', {
      method: 'POST',
      body: JSON.stringify({ ...input, runtime: 'codex', action: 'create' }),
    })
  }

  async browseProjectDirectories(
    deviceId: string,
    path?: string,
    showHidden = false
  ): Promise<RuntimeProjectDirectoryBrowseResponse> {
    try {
      return await browseProjectDirectory(
        (method, params, device) => this.requestRuntime(method, params, device),
        deviceId,
        path,
        { scope: 'filesystem', showHidden }
      )
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (/remote_control_disabled/i.test(message)) {
        throw new Error(
          '该设备暂未开启远程任务控制或桌面端尚未更新，请在桌面端 Wework 开启远程控制并更新重启后重试，当前可先手动输入路径'
        )
      }
      const unsupported = /unsupported_method|Unsupported runtime RPC method|not supported/i.test(
        message
      )
      if (!unsupported) throw cause
      throw new Error('请更新执行设备上的 Wework 后重试，也可手动输入完整路径')
    }
  }

  upsertLocalProject(
    input: RuntimeLocalProjectUpsertRequest
  ): Promise<RuntimeLocalProjectUpsertResponse> {
    return this.requestRuntime('runtime.projects.upsert_local', { ...input }, input.deviceId)
  }

  renameWorkspace(input: RuntimeWorkspaceRenameRequest): Promise<RuntimeWorkspaceOpenResponse> {
    return this.requestRuntime('runtime.workspaces.rename', { ...input }, input.deviceId)
  }

  removeWorkspace(input: RuntimeWorkspaceRemoveRequest): Promise<RuntimeWorkspaceOpenResponse> {
    return this.requestRuntime('runtime.workspaces.remove', { ...input }, input.deviceId)
  }

  setProjectPinned(input: RuntimeProjectPinRequest): Promise<RuntimeSidebarMutationResponse> {
    return this.requestRuntime('runtime.sidebar.projects.pin', { ...input }, input.deviceId)
  }

  listArchivedConversations(
    input: ArchivedConversationsListRequest & { deviceId: string }
  ): Promise<ArchivedConversationsListResponse> {
    return this.requestRuntime('runtime.archived_conversations.list', { ...input }, input.deviceId)
  }

  unarchiveConversation(address: RuntimeTaskArchiveRequest): Promise<RuntimeTaskArchiveResponse> {
    return this.requestRuntime(
      'runtime.archived_conversations.unarchive',
      { ...address },
      address.deviceId
    )
  }

  deleteArchivedConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
    return this.requestRuntime(
      'runtime.archived_conversations.delete',
      { ...address },
      address.deviceId
    )
  }

  setRuntimeTaskPinned(input: RuntimeTaskPinRequest): Promise<RuntimeSidebarMutationResponse> {
    return this.requestRuntime('runtime.sidebar.tasks.pin', { ...input }, input.deviceId)
  }

  renameRuntimeTask(input: RuntimeTaskRenameRequest): Promise<RuntimeTaskArchiveResponse> {
    return this.requestRuntime('runtime.tasks.rename', { ...input }, input.address.deviceId)
  }

  archiveConversation(address: RuntimeTaskArchiveRequest): Promise<RuntimeTaskArchiveResponse> {
    return this.requestRuntime('runtime.tasks.archive', { ...address }, address.deviceId)
  }

  async assistantAccount(signal?: AbortSignal): Promise<PersonalAssistantAccount | null> {
    const response = await this.request<{ assistant: PersonalAssistantAccount | null }>(
      '/v1/personal-assistant',
      { signal }
    )
    return response.assistant
  }

  async saveAssistantDefinitions(definitions: AssistantDefinitionInput[], revision?: string) {
    const response = await this.request<{ assistant: PersonalAssistantAccount }>(
      '/v1/personal-assistant',
      {
        method: revision === undefined ? 'POST' : 'PATCH',
        body: JSON.stringify(
          revision === undefined ? { definitions } : { revision, desired: { definitions } }
        ),
      }
    )
    return response.assistant
  }

  assistantSettings(ownerId: number, deviceId: string) {
    return this.requestRuntime<PersonalStandInSettings>(
      'runtime.stand_in.personal.get',
      { userId: ownerId },
      deviceId
    )
  }

  saveAssistantSettings(settings: PersonalStandInSettings, deviceId: string) {
    const {
      cloudDefinitionRevision,
      bindableTeams,
      portableTeam,
      teamImportVersion,
      teamCopyVersion,
      ...configuration
    } = settings
    return this.requestRuntime<PersonalStandInSettings>(
      'runtime.stand_in.personal.save',
      {
        userId: settings.userId,
        settings: configuration,
      },
      deviceId
    )
  }

  startAssistantConversation(
    ownerId: number,
    deviceId: string,
    roleId: string,
    message: string,
    {
      attachmentIds,
      localAttachments,
      ...options
    }: Record<string, unknown> & RuntimeAttachmentInput
  ) {
    const local = this.local?.runtime.ownsDevice(deviceId) ? this.local : null
    if ((attachmentIds?.length || localAttachments?.length) && !local)
      throw new Error('该执行器的助理首条消息不支持云端附件，请先发送文字创建会话。')
    const attachments =
      local?.resolveAttachments(deviceId, { attachmentIds, localAttachments }) ?? []
    return this.requestRuntime<RuntimeTaskAddress>(
      'runtime.stand_in.conversation',
      {
        userId: ownerId,
        ...(roleId !== '@primary' ? { roleId } : {}),
        message,
        options: { ...options, attachments },
      },
      deviceId
    )
  }

  async assistantRuntimeWork(
    deviceId: string,
    deviceName: string,
    signal?: AbortSignal,
    onListed?: (taskId: string) => void
  ) {
    const work = await this.requestRuntime<unknown>('runtime.tasks.list', {}, deviceId, signal)
    return adaptRuntimeWorkListResponse(work, deviceId, deviceName, onListed)
  }

  async pendingRuntimeWork(
    deviceId: string,
    signal: AbortSignal,
    deviceName?: string,
    viewerIds?: number[]
  ) {
    throwIfAborted(signal)
    const local = this.local?.runtime.ownsDevice(deviceId) ? this.local.runtime : undefined
    if (!local && isPhoneLocalDeviceId(deviceId)) throw new Error('本机执行环境尚未就绪')
    const guard = local?.createRequestGuard(deviceId, signal)
    const params = {
      pendingOnly: true,
      preferCached: true,
      ...(local && viewerIds ? { localIssueUserIds: viewerIds } : {}),
    }
    const response = local
      ? await local.request('runtime.tasks.list', params, undefined, signal)
      : await this.requestRuntime<unknown>('runtime.tasks.list', params, deviceId, signal)
    guard?.()
    throwIfAborted(signal)
    return adaptRuntimeWorkListResponse(response, deviceId, deviceName)
  }

  sameRuntimeDevice(deviceId: string, alias: string) {
    return deviceId === alias || !!this.runtime?.sameRuntimeDevice?.(deviceId, alias)
  }

  async assistantWork(
    ownerId: number,
    deviceId: string,
    deviceName: string,
    onListed?: (taskId: string) => void
  ) {
    const [work, inbox] = await Promise.all([
      this.assistantRuntimeWork(deviceId, deviceName, undefined, onListed),
      this.assistantInbox(ownerId, deviceId),
    ])
    return { work, inbox }
  }

  assistantInbox(ownerId: number, deviceId: string, signal?: AbortSignal) {
    return this.requestRuntime<{
      items: Array<{
        id?: string
        taskId: string
        roleId: string
        title: string
        updatedAt: string
        status: 'pending' | 'needs_grouping' | 'sending' | 'sent' | 'failed'
        messageCount: number
        source?: { name?: string; providerId?: string }
        latestMessage?: { text: string } | null
        error?: string | null
        task?: RuntimeTaskSummary | null
      }>
      sourceErrors: Array<{ error: { code: string; message: string } }>
    }>('runtime.stand_in.work.list', { userId: ownerId }, deviceId, signal)
  }

  reportRuns(
    userId: number,
    deviceId: string,
    roleId: string,
    reportTaskIds: string[],
    signal?: AbortSignal
  ) {
    return this.requestRuntime<{ report: Record<string, unknown> }>(
      'runtime.stand_in.work.list',
      { userId, roleId, reportTaskIds },
      deviceId,
      signal
    )
  }

  async continueAssistantWork(
    address: RuntimeTaskAddress,
    message: string,
    expectedStandInRun: number,
    clientUserMessageId: string
  ) {
    const input = { address, message, expectedStandInRun, clientUserMessageId }
    const local = this.local?.runtime
    if (isPhoneLocalDeviceId(address.deviceId) && !local?.ownsDevice(address.deviceId))
      throw new Error('当前账号的本机执行环境尚未就绪')
    const result = local?.ownsDevice(address.deviceId)
      ? await local.requestUserWork<RuntimeSendResponse>(
          address.taskId,
          'Wework 正在执行',
          'runtime.tasks.send',
          {
            ...input,
            taskId: address.taskId,
          }
        )
      : await this.observeConsent(address, this.remoteMessages.sendRuntimeMessage(input))
    if (!result.accepted || result.taskId !== address.taskId)
      throw new Error('未能确认提交结果，请打开原任务核对最新状态。')
  }

  assistantProposal(userId: number, deviceId: string, roleId?: string) {
    return this.requestRuntime<AssistantConfigurationProposal | null>(
      'runtime.stand_in.proposal.get',
      { userId, roleId },
      deviceId
    )
  }

  resolveAssistantProposal(userId: number, deviceId: string, proposalId: string, accept: boolean) {
    return this.requestRuntime<PersonalStandInSettings>(
      'runtime.stand_in.proposal.resolve',
      { userId, proposalId, accept },
      deviceId
    )
  }

  assistantConnectionProviders(deviceId: string) {
    return this.requestRuntime<{
      items: Array<{
        id: string
        displayName: string
        availability: { status: string; accountName?: string }
      }>
    }>('runtime.connections.catalog', {}, deviceId)
  }

  assistantMemories(ownerId: number, deviceId: string) {
    return this.requestRuntime<{
      items: Array<{ id: string; content: string; scope: { kind: string; roleId?: string } }>
    }>('runtime.stand_in.memory.list', { userId: ownerId }, deviceId)
  }

  assistantLearningReport(ownerId: number, deviceId: string, roleId: string) {
    return this.requestRuntime<{
      iterations: number
      latest: { status: string; evaluatedAt: string; sampleCount: number | null } | null
    }>(
      'runtime.stand_in.proposal.get',
      { userId: ownerId, ...(roleId === '@primary' ? {} : { roleId }), learningReport: true },
      deviceId
    )
  }

  async notificationTask(deviceId: string, taskId: string, signal: AbortSignal) {
    const generation = this.backendGeneration
    const task = await notificationTask(
      taskId,
      this.runtime?.isAppDevice?.(deviceId) === true,
      (method, params) => this.requestRuntime(method, params, deviceId, signal),
      () => this.collaborationTask(deviceId, taskId, signal)
    )
    this.assertBackendGeneration(generation)
    return task
  }

  async collaborationTask(deviceId: string, taskId: string, signal?: AbortSignal) {
    const generation = this.backendGeneration
    type Result = {
      success: boolean
      task?: import('@/types/runtime').RuntimeTaskSummary
      code?: string
    }
    const method = 'runtime.tasks.get'
    const local = this.local?.runtime
    if (isPhoneLocalDeviceId(deviceId) && !local?.ownsDevice(deviceId))
      throw new Error('当前账号的本机执行环境尚未就绪')
    const result = local?.ownsDevice(deviceId)
      ? await local.request<Result>(method, { taskId }, undefined, signal)
      : await this.requestRuntime<Result>(method, { taskId }, deviceId, signal)
    this.assertBackendGeneration(generation)
    if (!result.success)
      throw new Error(result.code === 'task_archived' ? '任务已归档' : '关联任务不可用')
    return result.task
  }

  assistantModels(deviceId: string) {
    return this.requestRuntime<{ models: RunnerModel[] }>('runtime.runner.catalog', {}, deviceId)
  }

  private async requestRuntime<T>(
    method: string,
    params: Record<string, unknown>,
    deviceId: string,
    signal?: AbortSignal
  ): Promise<T> {
    if (!deviceId.trim()) throw new Error('Runtime target device is required')
    if (!this.runtime) throw new Error('Runtime connection is unavailable')
    return signal
      ? this.runtime.request<T>(method, params, deviceId, undefined, { signal })
      : this.runtime.request<T>(method, params, deviceId)
  }

  async getTranscript(
    address: RuntimeTaskAddress,
    options: TranscriptPageOptions = {}
  ): Promise<RuntimeTranscriptResponse> {
    if (this.runtime?.isAppDevice?.(address.deviceId)) {
      const response = await this.readTranscriptPackets({
        ...address,
        limit: TRANSCRIPT_PAGE_SIZE,
        ...options,
      })
      recordMobileDiagnostic('[MobileTranscript] App page received', {
        turns: response.turns?.length,
        before: Boolean(options.beforeCursor),
      })
      return projectMobileRuntimeTranscript(response)
    }
    if (!this.runtime?.getTranscript) throw new Error('Runtime connection is unavailable')
    return this.runtime.getTranscript(address, options)
  }

  /** Read raw question pages so answers from later turns can resolve earlier pages. */
  getPendingTranscript(address: RuntimeTaskAddress, beforeCursor?: string, signal?: AbortSignal) {
    const params = {
      ...address,
      beforeCursor,
      limit: 100,
      includeFullContent: true,
      interactionHistoryOnly: true,
    }
    const device = this.runtime
    const local = this.local?.runtime
    const { deviceId } = address
    if (local?.ownsDevice(deviceId))
      return this.readTranscriptPackets(
        params,
        signal,
        query => local.request('runtime.tasks.transcript', query, undefined, signal),
        local.createRequestGuard(deviceId, signal)
      )
    if (isPhoneLocalDeviceId(deviceId)) throw new Error('本机执行环境尚未就绪')
    if (!device) throw new Error('Runtime connection is unavailable')
    if (address.projectSession || device.isAppDevice?.(deviceId))
      return this.observeConsent(address, this.readTranscriptPackets(params, signal))
    return this.readTranscriptPackets(params, signal, query =>
      device.request('runtime.tasks.transcript', query, deviceId, TRANSCRIPT_ACK_TIMEOUT_MS, {
        signal,
        relayTimeoutSeconds: TRANSCRIPT_TIMEOUT_MS / 1000,
      })
    )
  }

  /** An isolated child-thread read never changes the parent's active conversation. */
  async getSubagentTranscript(
    address: RuntimeTaskAddress,
    threadId: string,
    signal?: AbortSignal
  ): Promise<RuntimeTranscriptResponse> {
    return readMobileSubagentTranscript(
      address,
      threadId,
      {
        device: this.runtime,
        local: this.local?.runtime,
        read: (params, request, guard) =>
          this.readTranscriptPackets(params, signal, request, guard),
        post: query => this.postTranscriptPacket(query, signal),
      },
      signal
    )
  }

  private postTranscriptPacket(query: Record<string, unknown>, signal?: AbortSignal) {
    return this.request(
      TRANSCRIPT_ENDPOINT,
      { method: 'POST', body: JSON.stringify(query), signal },
      { ms: TRANSCRIPT_TIMEOUT_MS, message: '读取会话记录超时' }
    )
  }

  private async readTranscriptPackets(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    request: (query: Record<string, unknown>) => Promise<unknown> = query =>
      this.postTranscriptPacket(query, signal),
    localGuard?: () => void
  ): Promise<CoreTranscript & { taskId: string }> {
    const generation = this.backendGeneration
    const assertCurrent =
      localGuard ??
      (() => {
        throwIfAborted(signal)
        this.assertBackendGeneration(generation)
      })
    try {
      const response = await readMobileRuntimeTranscript<CoreTranscript & { taskId: string }>(
        params,
        query => {
          assertCurrent()
          return request(query)
        },
        assertCurrent
      )
      assertCurrent()
      return response
    } catch (error) {
      recordMobileDiagnostic(
        localGuard
          ? '[MobileTranscript] Local read failed'
          : '[MobileTranscript] Backend read failed',
        {
          status: error instanceof RuntimeApiError ? error.status : undefined,
          errorType: error instanceof Error ? error.name : typeof error,
        }
      )
      throw error
    }
  }

  deleteWorktree(input: RuntimeWorktreeDeleteRequest): Promise<RuntimeWorktreeMutationResponse> {
    if (this.local?.runtime.ownsDevice(input.deviceId))
      return this.local.runtime.request('runtime.worktrees.delete', { ...input })
    return this.request('/runtime-work/worktrees/delete', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    policy?: RequestTimeout | 'abortable',
    token = this.getAccessToken(),
    useUpdatedToken = true
  ): Promise<T> {
    const payload = typeof init.body === 'string' ? JSON.parse(init.body) : null
    if (
      isPhoneLocalDeviceId(payload?.deviceId) ||
      isPhoneLocalDeviceId(payload?.address?.deviceId) ||
      path.startsWith('/devices/mobile-local')
    )
      throw new MobileRequestNotSentError('当前账号的本机执行环境尚未就绪')
    const abortable = policy === 'abortable'
    const timeout = abortable ? undefined : policy
    if (abortable) throwIfAborted(init.signal ?? undefined)
    const generation = this.backendGeneration
    const controller = new AbortController()
    const abort = () => controller.abort()
    init.signal?.addEventListener('abort', abort, { once: true })
    if (init.signal?.aborted) controller.abort()
    this.requests.add(controller)
    // Native cancellation can leave a pending read unresolved. Only actual bytes
    // advance the idle deadline; response headers alone do not count as progress.
    const idle = timeout && watchRequestIdleTime(controller, timeout)
    const wait = <R>(pending: Promise<R>) =>
      abortable ? abortableRuntimeRead(pending, controller.signal) : pending
    try {
      const pending = fetch(`${this.requireBackend().apiBaseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...init.headers,
        },
      }).catch(cause => {
        this.assertBackendGeneration(generation)
        if (
          path === TRANSCRIPT_ENDPOINT &&
          !controller.signal.aborted &&
          cause instanceof TypeError
        )
          throw new MobileTransportError(cause.message)
        throw cause
      })

      const response = await (idle ? idle.headers(pending) : wait(pending))
      this.assertBackendGeneration(generation)
      if (abortable) throwIfAborted(controller.signal)
      const body =
        response.status === 204
          ? null
          : parseTextBody(await (idle ? idle.text(response) : wait(response.text())))
      this.assertBackendGeneration(generation)
      if (abortable) throwIfAborted(controller.signal)
      const nextToken = this.getAccessToken()
      if (
        response.status === 401 &&
        useUpdatedToken &&
        token !== nextToken &&
        (!init.method || init.method === 'GET')
      )
        return this.request<T>(path, init, policy, nextToken, false)
      if (!response.ok) {
        const message = errorMessage(body) ?? `请求失败 (${response.status})`
        throw new RuntimeApiError(message, response.status, body)
      }
      return body as T
    } catch (error) {
      if (idle?.expired && timeout) throw new MobileTransportError(timeout.message)
      if (abortable) this.assertBackendGeneration(generation)
      throw error
    } finally {
      idle?.dispose()
      this.requests.delete(controller)
      init.signal?.removeEventListener('abort', abort)
    }
  }

  private async executeDeviceCommand(
    deviceId: string,
    input: {
      commandKey: string
      path?: string
      args?: string[]
      timeoutSeconds: number
      maxOutputBytes?: number
      signal?: AbortSignal
    }
  ): Promise<RuntimeDeviceCommandResponse> {
    const response = this.local?.runtime.ownsDevice(deviceId)
      ? await this.local.runtime.request<RuntimeDeviceCommandResponse>(
          'device.execute_command',
          {
            deviceId,
            command_key: input.commandKey,
            path: input.path,
            args: input.args,
            timeout_seconds: input.timeoutSeconds,
            max_output_bytes: input.maxOutputBytes ?? 4096,
          },
          input.timeoutSeconds * 1000 + 10_000,
          input.signal
        )
      : await this.request<RuntimeDeviceCommandResponse>(
          `/devices/${encodeURIComponent(deviceId)}/commands`,
          {
            method: 'POST',
            signal: input.signal,
            body: JSON.stringify({
              command_key: input.commandKey,
              ...(input.path !== undefined ? { path: input.path } : {}),
              ...(input.args ? { args: input.args } : {}),
              timeout_seconds: input.timeoutSeconds,
              max_output_bytes: input.maxOutputBytes ?? 4096,
            }),
          }
        )
    if (!response || typeof response.success !== 'boolean') {
      throw new Error('设备返回了无效的命令响应')
    }
    return response
  }

  private async readWorkspaceCommand(
    deviceId: string,
    root: string,
    taskId: string | undefined,
    input: {
      commandKey: string
      visualization?: boolean
      path: string
      args?: string[]
      timeoutSeconds: number
      maxOutputBytes: number
      signal?: AbortSignal
    }
  ): Promise<RuntimeDeviceCommandResponse> {
    const scoped = {
      root,
      path: input.path,
      commandKey: input.commandKey,
      ...(taskId ? { taskId } : {}),
      ...(input.args ? { args: input.args } : {}),
    }
    if (input.visualization && taskId && this.local?.runtime.ownsDevice(deviceId)) {
      return this.local.runtime.request<RuntimeDeviceCommandResponse>(
        'runtime.workspace.read',
        scoped,
        input.timeoutSeconds * 1000 + 10_000,
        input.signal
      )
    }
    if (!this.runtime?.isAppDevice?.(deviceId)) {
      // Only a task-aware executor can authorize a separate output directory.
      if (
        input.visualization &&
        !isWorkspacePathWithin(input.path, normalizeAbsoluteWorkspacePath(root, '无效的任务目录'))
      )
        throw new Error('交互预览文件不在当前工作区内')
      return this.executeDeviceCommand(deviceId, input)
    }
    return this.runtime.request<RuntimeDeviceCommandResponse>(
      'runtime.workspace.read',
      scoped,
      deviceId,
      input.timeoutSeconds * 1000 + 10_000,
      { signal: input.signal, relayTimeoutSeconds: input.timeoutSeconds }
    )
  }
}

function isWorkspaceSearchResponse(value: unknown): value is RuntimeWorkspaceSearchResponse {
  if (!value || typeof value !== 'object' || !('files' in value) || !Array.isArray(value.files)) {
    return false
  }
  return value.files.every(
    item =>
      item &&
      typeof item === 'object' &&
      typeof item.root === 'string' &&
      typeof item.path === 'string' &&
      typeof item.fileName === 'string' &&
      (item.matchType === 'file' || item.matchType === 'directory') &&
      Number.isFinite(item.score) &&
      (item.indices == null ||
        (Array.isArray(item.indices) &&
          item.indices.every(
            (index: unknown) => Number.isSafeInteger(index) && Number(index) >= 0
          )))
  )
}

async function downloadRuntimeAttachment(
  url: string,
  destinationUri: string,
  token: string,
  signal?: AbortSignal
): Promise<RuntimeAttachmentDownload> {
  const [{ File }, { createDownloadResumable, FileSystemSessionType }] = await Promise.all([
    import('expo-file-system'),
    import('expo-file-system/legacy'),
  ])
  throwIfAborted(signal)
  const destination = new File(destinationUri)
  if (destination.exists) throw new Error('附件下载目标已存在')
  const download = createDownloadResumable(url, destinationUri, {
    headers: { Authorization: `Bearer ${token}` },
    sessionType: FileSystemSessionType.FOREGROUND,
  })
  let cancellation: Promise<unknown[]> | undefined
  const cancel = () => {
    cancellation ??= download.cancelAsync().then(
      () => [],
      error => [error]
    )
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const response = await download.downloadAsync()
    const cancellationErrors = await cancellation
    if (cancellationErrors?.length) throw cancellationErrors[0]
    throwIfAborted(signal)
    if (!response) throw mobileAbortError()
    if (response.status < 200 || response.status >= 300)
      throw new RuntimeApiError(`附件下载失败（HTTP ${response.status}）`, response.status)
    const headers = new Headers(response.headers)
    return {
      filename: attachmentDownloadName(headers.get('content-disposition')),
      mimeType:
        (headers.get('content-type') ?? response.mimeType)?.split(';')[0]?.trim().toLowerCase() ||
        undefined,
    }
  } catch (cause) {
    const errors = [cause, ...((await cancellation) ?? []).filter(error => error !== cause)]
    // Wait for native cancellation before removing any partially written output.
    if (destination.exists) {
      try {
        destination.delete()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, '附件下载失败，临时文件清理失败')
    throw cause
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

function attachmentDownloadName(disposition: string | null): string | undefined {
  if (!disposition) return undefined
  const extended = /(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]*)/i.exec(disposition)
  const ordinary = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(disposition)
  const raw = extended
    ? decodeURIComponent(extended[1]!.trim())
    : (ordinary?.[1]?.replace(/\\(.)/g, '$1') ?? ordinary?.[2]?.trim())
  const filename = raw
    ?.split(/[\\/]/)
    .at(-1)
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  return filename && filename !== '.' && filename !== '..' ? filename : undefined
}

async function uploadRuntimeFile(
  input: Parameters<RuntimeFileUploader>[0]
): Promise<RuntimeFileUploadResult> {
  const { Directory, File, Paths, UploadType } = await import('expo-file-system')
  throwIfAborted(input.signal)
  const source = new File(input.uri)
  if (!source.exists) throw new Error('无法读取所选附件')
  if (source.size > 100 * 1024 * 1024) throw new Error('附件不能超过 100 MB')

  const uploadDirectory = new Directory(
    Paths.cache,
    'wegent-attachment-uploads',
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  )
  uploadDirectory.create({ idempotent: true, intermediates: true })
  const stagedFile = new File(uploadDirectory, safeUploadName(input.name))
  try {
    await source.copy(stagedFile)
    throwIfAborted(input.signal)
    return await stagedFile.upload(input.url, {
      signal: input.signal,
      fieldName: 'file',
      headers: input.headers,
      httpMethod: 'POST',
      mimeType: input.mimeType,
      sessionType: 'foreground',
      uploadType: UploadType.MULTIPART,
    })
  } finally {
    if (uploadDirectory.exists) uploadDirectory.delete()
  }
}

function safeUploadName(name: string): string {
  return name.trim().replace(/[\\/\0]/g, '_') || 'attachment'
}

function parseTextBody(text: string): unknown {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function errorMessage(body: unknown): string | null {
  if (typeof body === 'string') return body
  if (!body || typeof body !== 'object') return null
  const record = body as Record<string, unknown>
  if (typeof record.detail === 'string') return record.detail
  if (record.detail && typeof record.detail === 'object') {
    const detail = record.detail as Record<string, unknown>
    if (typeof detail.message === 'string') return detail.message
  }
  if (typeof record.message === 'string') return record.message
  return null
}
