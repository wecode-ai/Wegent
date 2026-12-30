import type { WegentUser } from '@/auth/authClient'
import type {
  Attachment,
  ModelSelectionConfig,
  RuntimeAttachment,
  RuntimeAttachmentInput,
  RuntimeCreateRequest,
  RuntimeCreateResponse,
  RuntimeInputDelivery,
  RuntimeSendOptions,
  RuntimeSendResponse,
  RuntimeTaskAddress,
  RuntimeUploadAsset,
  RequestUserInputResponse,
  RunnerModel,
} from '@/types/runtime'
import {
  buildLocalRuntimeExecutionRequest,
  createRuntimeTurnSeed,
} from '../../../packages/chat-core/src/local-runtime-execution'
import {
  isCloudModelType,
  runtimeReasoningConfig,
} from '../../../packages/chat-core/src/local-runtime-model'
import { requestUserInputResponseText } from '../../../packages/chat-core/src/runtime-user-input'
import { runtimePermissionMode } from '../../../packages/chat-core/src/runtime-permission'
import { localRuntimeFileReference } from '@/domain/localRuntimeFiles'
import type { RuntimeSessionConfig } from './backendConfig'
import { runtimeModelConfig } from './runtimeModelConfig'
import type { LocalRuntime } from './localRuntime'
import { MobileRequestNotSentError } from './mobileAbort'
import type { PhoneLocalModelStore } from './phoneLocalModels'

export type DeviceModelList = {
  models: RunnerModel[]
  catalog_error?: string | null
  accountModels?: Promise<{ models: RunnerModel[]; error?: string }>
}

/** The PC's trusted local IPC path, using the phone's workspace and Codex home. */
export class LocalRuntimeApi {
  private nextAttachmentId = -1
  private backendIdentity: string | null = null
  private backendGeneration = 0
  private readonly attachments = new Map<number, { deviceId: string; attachment: Attachment }>()

  constructor(
    readonly runtime: LocalRuntime,
    private config: RuntimeSessionConfig | null,
    private readonly getAccessToken: () => string,
    private readonly user: WegentUser,
    private readonly models?: Pick<PhoneLocalModelStore, 'sync'>
  ) {}

  updateBackend(config: RuntimeSessionConfig | null, userId = 0): void {
    const identity = config ? `${config.apiBaseUrl}\0${userId}` : null
    if (identity !== this.backendIdentity) {
      this.backendGeneration += 1
      this.backendIdentity = identity
    }
    this.config = config
  }

  private modelContext(modelType?: string | null) {
    if (!isCloudModelType(modelType)) return null
    if (!this.config) throw new Error('请先登录 Wegent 以使用该模型')
    return { config: this.config, token: this.getAccessToken(), generation: this.backendGeneration }
  }

  private assertModelContext(context: ReturnType<LocalRuntimeApi['modelContext']>): void {
    if (context && context.generation !== this.backendGeneration)
      throw new Error('Wegent 账号已变化，请重新选择模型后发送')
  }

  async listModels(): Promise<DeviceModelList> {
    const errors: string[] = []
    const record = (error: unknown) => {
      errors.push(error instanceof Error ? error.message : String(error))
      return null
    }
    let retained: { models: RunnerModel[]; errors?: string[] } | undefined
    await this.models
      ?.sync(this.runtime, undefined, true, catalog => {
        retained = catalog
      })
      .catch(record)
    let settled = false
    let active = false
    const generation = this.runtime.status.generation
    const accounts = this.runtime.readAccounts().then(
      value => {
        settled = true
        active = !!value.activeAccountId
        return undefined
      },
      error => {
        settled = true
        return error instanceof Error ? error.message : String(error)
      }
    )
    const catalog =
      retained ??
      (await this.runtime.request<{ models: RunnerModel[]; errors: string[] }>(
        'runtime.runner.catalog'
      ))
    if (!Array.isArray(catalog.models)) throw new Error('本机返回了无效的模型目录')
    const independent = catalog.models.filter(model => model.provider !== 'openai')
    const result: DeviceModelList = { models: independent }
    if (settled || !independent.length) {
      const error = await accounts
      if (error) errors.push(error)
      if (active) result.models = catalog.models
    } else {
      result.accountModels = accounts.then(error => ({
        models: active && generation === this.runtime.status.generation ? catalog.models : [],
        error,
      }))
    }
    result.catalog_error = [...errors, ...(catalog.errors ?? [])].join(', ') || null
    return result
  }

  private async prepareModel(
    modelId: string | undefined | null,
    modelType: string | undefined | null,
    queueIfBusy = false
  ) {
    const context = this.modelContext(modelType)
    if (!context && modelId?.startsWith('local-model:'))
      await this.models?.sync(this.runtime, modelId, queueIfBusy)
    return context
  }

  async createConversation(data: RuntimeCreateRequest): Promise<RuntimeCreateResponse> {
    this.assertDevice(data.deviceId)
    const context = await this.prepareModel(data.modelId, data.modelType)
    this.assertModelContext(context)
    const source = data.execution?.workspace.source ?? 'local_path'
    const executionRequest = this.executionRequest(
      {
        taskId: data.taskId,
        workspacePath: data.workspacePath,
        runtimeProjectKey: data.runtimeProjectKey,
        runtimeWorkspaceRoots: data.runtimeWorkspaceRoots,
        title: data.title,
        message: data.message,
        clientUserMessageId: data.clientUserMessageId,
        selection: {
          modelName: data.modelId,
          modelType: data.modelType,
          options: data.modelOptions,
        },
        attachments: this.resolveAttachments(data.deviceId, data),
        newSession: true,
        standaloneChatWorkspace: data.standaloneChatWorkspace,
        workspaceSource: source,
        branch: data.execution?.workspace.branch,
      },
      context
    )
    const payload = { ...data, executionRequest }
    // Local attachment IDs only index this adapter; the executor receives guest paths.
    delete payload.attachmentIds
    delete payload.localAttachments
    return this.runtime.requestUserWork(data.taskId, data.title, 'runtime.tasks.create', payload)
  }

  async sendMessage(
    address: RuntimeTaskAddress,
    message: string,
    clientUserMessageId: string,
    selection: ModelSelectionConfig,
    options: RuntimeSendOptions = {}
  ): Promise<RuntimeSendResponse> {
    const { queueIfBusy = false, initialGoal } = options
    let executionRequest: Record<string, unknown>
    try {
      this.assertDevice(address.deviceId)
      const context = await this.prepareModel(selection.modelName, selection.modelType, queueIfBusy)
      this.assertModelContext(context)
      executionRequest = this.executionRequest(
        {
          taskId: address.taskId,
          workspacePath: address.workspacePath,
          title: address.taskId,
          message,
          clientUserMessageId,
          selection,
          attachments: this.resolveAttachments(address.deviceId, options),
          newSession: false,
          workspaceSource: 'local_path',
        },
        context
      )
    } catch (cause) {
      throw new MobileRequestNotSentError(cause instanceof Error ? cause.message : String(cause), {
        cause,
      })
    }
    return this.runtime.requestUserWork(
      address.taskId,
      'Wework 正在执行',
      options.interrupt ? 'runtime.tasks.interrupt_and_send' : 'runtime.tasks.send',
      {
        address,
        taskId: address.taskId,
        message,
        clientUserMessageId,
        modelSelection: selection,
        ...(options.guidanceCorrection ? { guidanceCorrection: options.guidanceCorrection } : {}),
        ...(queueIfBusy ? { queueIfBusy } : {}),
        ...(initialGoal ? { initialGoal } : {}),
        executionRequest,
      }
    )
  }

  respondToUserInput(
    address: RuntimeTaskAddress,
    response: RequestUserInputResponse,
    delivery?: RuntimeInputDelivery
  ): Promise<RuntimeSendResponse> {
    this.assertDevice(address.deviceId)
    return this.runtime.requestUserWork(address.taskId, 'Wework 正在执行', 'runtime.tasks.send', {
      address,
      taskId: address.taskId,
      message: requestUserInputResponseText(response),
      requestUserInputResponse: response,
      ...delivery,
    })
  }

  async uploadAttachment(asset: RuntimeUploadAsset): Promise<RuntimeAttachment> {
    if (asset.size && asset.size > 100 * 1024 * 1024) throw new Error('附件不能超过 100 MB')
    const { generation, deviceId } = this.runtime.status
    if (!deviceId) throw new Error('请先启动本机执行环境')
    const file = await this.runtime.importFile(asset.uri, asset.name, asset.signal)
    let workspaceFile
    try {
      workspaceFile = localRuntimeFileReference(deviceId, file.path)
    } catch (error) {
      this.runtime.discardImports([file.importId])
      throw error
    }
    const id = this.nextAttachmentId--
    const attachment: Attachment = {
      id,
      filename: asset.name,
      file_size: file.size,
      mime_type: asset.mimeType,
      status: 'ready',
      local_path: file.path,
      file_extension: /\.[^.]+$/.exec(asset.name)?.[0] ?? '',
      created_at: new Date().toISOString(),
    }
    const register = () => this.attachments.set(id, { deviceId, attachment })
    if (asset.stageLocalImport) {
      asset.stageLocalImport(this.runtime, generation, file.importId, register)
    } else {
      this.runtime.finishImports([file.importId], generation, asset.signal)
      register()
    }
    return {
      id,
      filename: asset.name,
      fileSize: file.size,
      mimeType: asset.mimeType,
      localPath: file.path,
      workspaceFile,
    }
  }

  resolveAttachments(
    deviceId: string,
    { attachmentIds = [], localAttachments = [] }: RuntimeAttachmentInput
  ): Attachment[] {
    this.assertDevice(deviceId)
    const invalid = '附件属于另一台设备或已过期，请在当前设备重新添加'
    if (attachmentIds.length !== localAttachments.length) throw new Error(invalid)
    // A restored transcript can reuse a new import's process-local ID.
    return attachmentIds.map((id, index) => {
      const original = localAttachments[index]
      const stored = this.attachments.get(id)
      if (
        !stored ||
        stored.deviceId !== deviceId ||
        original?.id !== id ||
        original.local_path !== stored.attachment.local_path ||
        (original.workspace_file !== undefined &&
          (original.workspace_file?.device_id !== deviceId ||
            original.workspace_file.path !== stored.attachment.local_path))
      )
        throw new Error(invalid)
      return stored.attachment
    })
  }

  private executionRequest(
    input: {
      taskId: string
      workspacePath?: string | null
      runtimeProjectKey?: string
      runtimeWorkspaceRoots?: string[]
      title: string
      message: string
      clientUserMessageId: string
      selection: ModelSelectionConfig
      attachments: Attachment[]
      newSession: boolean
      standaloneChatWorkspace?: boolean
      workspaceSource: 'local_path' | 'git_worktree'
      branch?: string
    },
    context: ReturnType<LocalRuntimeApi['modelContext']>
  ): Record<string, unknown> {
    if (runtimePermissionMode(input.selection.options) !== 'full-access')
      throw new Error(
        '手机执行环境不支持 Linux 只读或工作区沙盒。请明确选择“完整访问”后重试；访问范围仍受 App 沙盒限制。'
      )
    const { modelConfig, gateway } = runtimeModelConfig(
      input.selection,
      context ? { ...context.config, token: context.token } : null
    )
    return buildLocalRuntimeExecutionRequest({
      ...input,
      runtime: 'codex',
      turnSeed: createRuntimeTurnSeed(),
      modelConfig,
      reasoningConfig: runtimeReasoningConfig(input.selection.options),
      modelOptions: input.selection.options,
      cloudModelGateway: gateway,
      localDeviceId: this.runtime.status.deviceId!,
      user: { id: this.user.id, user_name: this.user.user_name, email: this.user.email ?? '' },
    })
  }

  private assertDevice(deviceId: string): void {
    if (!this.runtime.ownsDevice(deviceId)) throw new Error('任务不属于当前手机执行环境')
  }
}
