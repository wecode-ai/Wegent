import { useScopedDraft, type ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { webcrypto } from 'node:crypto'
import { WorkbenchOwnerLeaseContext } from './workbenchContexts'
import { WorkspaceTabSurface } from '@/AppWorkspaceRoutes'
import { renderRuntimeTaskLifecycle } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStreamCoordinator.fixtures'
import { listWegentInstalledConnectorApps } from '@/api/cloud/connectorApps'
import type { RuntimeTaskForkTransport } from '@/api/executorAccess'
import * as desktopHost from '@/api/dsh/desktopHost'
import { createHybridWorkbenchServices } from '@/api/hybrid/hybridServices'
import { clearLocalCodexPluginsReadStateCache } from '@/api/local/codexPlugins'
import {
  createRuntimeWorkApiFromIpc,
  resetLocalRuntimeChatStreamsForTests,
} from '@/api/local/localServices'
import { LOCAL_USER } from '@/api/local/localSession'
import { ChatInput } from '@/components/chat/ChatInput'
import {
  getComposerApps,
  replaceComposerApps,
  resetComposerAppsMemory,
} from '@/components/chat/composer/composerAppsSnapshot'
import { appReference } from '@/components/chat/composer/composerMentionCandidates'
import { TaskPlanProgress } from '@/components/chat/composer/TaskPlanProgress'
import { MessageList } from '@/components/chat/MessageList'
import { isRequestUserInputBlock } from '@wegent/chat-core/runtime-user-input'
import {
  RUNTIME_RETRY_CONTINUATION_PROMPT,
  useWorkbenchPaneSession,
} from '@/components/layout/useWorkbenchPaneSession'
import { useRuntimeTaskTurnFork } from '@/components/layout/useRuntimeTaskTurnFork'
import { SingleWorkbenchPane } from '@/components/layout/workbenchPanePresentation'
import { createForkAcknowledgementDrain, runRuntimeTaskFork } from './runtimeTaskForkOperation'
import * as forkAckStorage from './runtimeTaskForkAckStorage'
import {
  getWorkbenchPaneKey,
  type WorkbenchPaneIdentity,
} from '@/components/layout/workbenchPaneIdentity'
import {
  getArchivedCleanupError,
  resetArchivedConversationsSettingsStateForTest,
} from '@/components/settings/archivedConversationsSettingsState'
import { buildAutomationTaskOptions } from '../../../dsh/ui-automations/src/automationDraft'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import { importDshUiModule } from '@/features/dsh-runtime/dshUiModules'
import { writePluginInventory } from '@/features/plugins/pluginInventory'
import {
  clearPluginMarketplaceCache,
  getPluginMarketplaceCache,
  pluginMarketplaceCacheKey,
  removePluginMarketplaceInstallation,
} from '@/features/plugins/pluginMarketplaceCache'
import {
  LOCAL_PLUGIN_SKILLS_CHANGED_EVENT,
  PLUGIN_TRIAL_QUEUED_EVENT,
} from '@/features/plugins/pluginTrial'
import { emptyPluginComponents } from '@/features/plugins/slimPluginComponents'
import {
  WorkspaceTabActivityContext,
  WorkspaceTabsContext,
  WorkspaceTabsSessionContext,
  type WorkspaceTabsContextValue,
} from '@/features/workspace-tabs/workspaceTabsContextValue'
import { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import i18n from '@/i18n'
import {
  qualifyLocalRuntimeSource,
  qualifyLocalRuntimeWork,
} from '@/lib/local-runtime-sidebar-identity'
import {
  buildRuntimeTaskRoute,
  navigateTo,
  parseRuntimeTaskRoute,
  WORKSPACE_NAVIGATION_EVENT,
} from '@/lib/navigation'
import { runtimeProjectUiId, standaloneRuntimeProjectKey } from '@/lib/runtime-project'
import {
  appendRuntimeTerminalContext,
  resetRuntimeTerminalContextForTests,
} from '@/lib/runtime-terminal-context'
import { requestWorkbenchNewChat } from '@/lib/workbenchComposerFocus'
import type { ChatStreamHandlers } from '@/stream/chatStream'
import type {
  Attachment,
  DeviceInfo,
  InstalledPlugin,
  LocalDeviceApp,
  NormalizedRuntimeMessage,
  ProjectWithTasks,
  RuntimeGoal,
  RuntimeGoalGetResponse,
  RuntimeGuidanceResponse,
  RuntimeLocalProjectUpsertRequest,
  RuntimeTaskAddress,
  RuntimeTaskCreateResponse,
  RuntimeTaskForkRequest,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
  RuntimeTranscriptTurn,
  RuntimeWorkListResponse,
  Team,
  TurnFileChangesSummary,
  UnifiedModel,
  User,
} from '@/types/api'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  createContext,
  createRef,
  forwardRef,
  memo,
  StrictMode,
  useContext,
  useCallback,
  useSyncExternalStore,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { writeCachedRemoteRuntimeWork, workbenchCacheScope } from './remoteRuntimeWorkCache'
import { modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import {
  applyRuntimeConversationAction,
  archiveRuntimeConversation,
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationMessages,
  getRuntimeConversationMetadata,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
  isRuntimeConversationArchived,
  setRuntimeConversationGoal,
} from './runtimeConversationCache'
import { resetRuntimeConversationQueueControllersForTests } from './runtimeConversationQueueController'
import {
  RuntimeTaskLifecycleStore,
  useRuntimeTaskLifecycle,
  useRuntimeTaskLifecycleStore,
  useRuntimeTaskLifecycleStoreSnapshot,
} from './runtimeTaskLifecycle'
import { createRuntimeUserMessage } from './runtimeUserMessage'
import { useWorkbench } from './useWorkbench'
import { useWorkbenchTaskReminders, useWorkbenchSidebarReminders } from './runtimeTaskReminders'
import { WorkbenchProvider, type WorkbenchServices } from './WorkbenchProvider'
import { workbenchOwnershipKey } from './workbenchOwnership'
import { findRuntimeTask, readLastProjectId, writeLastProjectId } from './workbenchRuntimeHelpers'

const localExecutorMocks = vi.hoisted(() => ({
  connectLocalExecutorToBackend: vi.fn().mockResolvedValue({ running: true, ready: true }),
  disconnectLocalExecutorFromBackend: vi.fn().mockResolvedValue({ running: true, ready: true }),
  ensureBundledPluginMarketplaceRegistered: vi.fn().mockResolvedValue(undefined),
  ensureLocalExecutorAvailable: vi.fn(),
  getLocalExecutorStatus: vi.fn(),
  ensureLocalExecutorStarted: vi.fn(),
  getInitializedBundledPluginMarketplace: vi.fn().mockReturnValue(null),
  getKnownLocalExecutorDeviceId: vi.fn().mockReturnValue('local-device'),
  requestLocalExecutor: vi.fn(),
  subscribeLocalExecutorEvents: vi.fn(),
}))

vi.mock('@/api/local/runtimeAuthStatus', () => ({
  getLocalCodexAuthStatus: vi.fn().mockResolvedValue({ sha256: 'test-account' }),
}))

vi.mock('@/api/cloud/connectorApps', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/cloud/connectorApps')>()),
  listWegentInstalledConnectorApps: vi.fn().mockResolvedValue({ apps: [] }),
}))

const pluginApiMocks = vi.hoisted(() => ({
  cloudListInstalledPlugins: vi.fn(),
}))

const runtimeWorkSyncMocks = vi.hoisted(() => ({
  installMainRuntimeWorkChangedListener: vi.fn(() => null),
  notifyMainRuntimeWorkChanged: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/api/plugins', () => ({
  createPluginApi: () => ({
    listInstalledPlugins: pluginApiMocks.cloudListInstalledPlugins,
  }),
}))

vi.mock('@/desktop/localExecutor', () => ({
  connectLocalExecutorToBackend: localExecutorMocks.connectLocalExecutorToBackend,
  disconnectLocalExecutorFromBackend: localExecutorMocks.disconnectLocalExecutorFromBackend,
  ensureBundledPluginMarketplaceRegistered:
    localExecutorMocks.ensureBundledPluginMarketplaceRegistered,
  ensureLocalExecutorAvailable: localExecutorMocks.ensureLocalExecutorAvailable,
  getLocalExecutorStatus: localExecutorMocks.getLocalExecutorStatus,
  ensureLocalExecutorStarted: localExecutorMocks.ensureLocalExecutorStarted,
  getInitializedBundledPluginMarketplace: localExecutorMocks.getInitializedBundledPluginMarketplace,
  getKnownLocalExecutorDeviceId: localExecutorMocks.getKnownLocalExecutorDeviceId,
  getKnownLocalExecutorRuntimeInstanceId: () => 'test-runtime',
  requestLocalExecutor: localExecutorMocks.requestLocalExecutor,
  subscribeLocalExecutorEvents: localExecutorMocks.subscribeLocalExecutorEvents,
}))

vi.mock('@/desktop/runtimeWorkSync', () => runtimeWorkSyncMocks)

function setElectronRuntime() {
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...window.__WEWORK_RUNTIME_CONFIG__,
    desktopHost: 'electron',
  }
}

function clearElectronRuntime() {
  delete window.__WEWORK_RUNTIME_CONFIG__
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 1,
    device_id: 'device-1',
    name: 'Project Device',
    status: 'online',
    is_default: true,
    device_type: 'cloud',
    bind_shell: 'claudecode',
    executor_version: '1.8.5',
    ...overrides,
  }
}

function createProject(overrides: Partial<ProjectWithTasks> = {}): ProjectWithTasks {
  return {
    id: 7,
    name: 'Wegent',
    tasks: [],
    config: {
      mode: 'workspace',
      execution: {
        targetType: 'local',
        deviceId: 'device-1',
      },
      workspace: {
        source: 'local_path',
        localPath: '/workspace/project-alpha',
      },
    },
    ...overrides,
  }
}

function createRuntimeGoal(overrides: Partial<RuntimeGoal> = {}): RuntimeGoal {
  return {
    threadId: 'thread-1',
    objective: '现有目标',
    status: 'active',
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1780000000000,
    updatedAt: 1780000000000,
    ...overrides,
  }
}

function createRuntimeWork(
  overrides: Partial<RuntimeWorkListResponse> = {}
): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { id: 7, name: 'Wegent' },
        deviceWorkspaces: [
          {
            id: 22,
            projectId: 7,
            deviceId: 'device-1',
            deviceName: 'Project Device',
            deviceStatus: 'online',
            workspacePath: '/workspace/project-alpha',
            mapped: true,
            available: true,
            tasks: [
              {
                taskId: 'runtime-a',
                workspacePath: '/workspace/project-alpha',
                title: 'Runtime A',
                runtime: 'claude_code',
              },
              {
                taskId: 'runtime-b',
                workspacePath: '/workspace/project-alpha',
                title: 'Runtime B',
                runtime: 'claude_code',
              },
              {
                taskId: 'runtime-restored',
                workspacePath: '/workspace/project-alpha',
                title: 'Restored runtime',
                runtime: 'codex',
              },
            ],
          },
        ],
        totalTasks: 3,
      },
    ],
    chats: [],
    totalTasks: 3,
    ...overrides,
  }
}

function createCloudComposerPlugin(deviceRouteId: string, attemptCount = 1): InstalledPlugin {
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledPlugin',
    metadata: { name: 'documents', namespace: 'default', labels: { id: '101' } },
    spec: {
      source: { type: 'marketplace', providerKey: 'wegent-market', pluginKey: 'documents' },
      displayName: 'Documents',
      description: 'Create documents',
      installState: 'installed',
      enabled: true,
      visibility: 'public',
      pluginId: 101,
      releaseId: 1001,
      manifest: { name: 'documents' },
      components: emptyPluginComponents(),
    },
    status: {
      state: 'enabled',
      devices: [
        {
          deviceId: deviceRouteId,
          desiredReleaseId: 1001,
          actualReleaseId: 1001,
          state: 'installed',
          attemptCount,
          updatedAt: '2026-10-26T00:00:00Z',
        },
        {
          deviceId: 'other-runtime-record',
          desiredReleaseId: 1001,
          state: 'failed',
          attemptCount: 1,
          updatedAt: '2026-10-26T00:00:00Z',
        },
      ],
    },
  }
}

function mockComposerDirectoryRoute(resolveRoute: () => string) {
  localExecutorMocks.requestLocalExecutor.mockImplementation(
    async (method: string, params?: unknown) => {
      if (method === 'executor.plugins.device_route')
        return { device_id: 'local-device', device_route_id: resolveRoute() }
      if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
      if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
      if (method === 'executor.plugins.personal.list')
        return { marketplacePath: '/personal', plugins: [] }
      if (method === 'executor.codex_home.config.read')
        return { enabledPluginKeys: [], disabledPluginKeys: [] }
      if (method === 'runtime.connectors.apps.sync') return { apps: [] }
      if (method === 'runtime.connectors.status') return { apps: [] }
      if (method === 'executor.plugins.links.list') return []
      if (method === 'codex.app_server_request') {
        const request = params as { method?: string }
        if (request.method === 'plugin/list' || request.method === 'plugin/installed')
          return { marketplaces: [] }
        if (request.method === 'app/list') return { data: [], nextCursor: null }
      }
      return {}
    }
  )
}

function createRemoteProjectRuntimeWork(name: string): RuntimeWorkListResponse {
  return createRuntimeWork({
    projects: [
      {
        project: {
          id: 7,
          key: '/srv/project-alpha',
          sidebarStateKey: 'remote-project-id',
          name,
          kind: 'remote',
          source: 'remote_project',
          stateDeviceId: 'local-device',
        },
        deviceWorkspaces: [
          {
            id: 22,
            projectId: 7,
            deviceId: 'remote-device',
            remoteHostId: 'remote-device',
            workspacePath: '/srv/project-alpha',
            workspaceSource: 'remote',
            mapped: true,
            available: true,
            tasks: [],
          },
        ],
        totalTasks: 0,
      },
    ],
    totalTasks: 0,
  })
}

function createRemoteProjectSyncServices(
  runtimeWorkApi: ReturnType<typeof createRuntimeWorkApiMock>,
  readWork: () => RuntimeWorkListResponse
): WorkbenchServices {
  const devices = [
    createDevice({ device_id: 'local-device', device_type: 'local' }),
    createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
  ]
  return createWorkbenchServices({
    getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
    deviceApi: {
      listDevices: vi.fn().mockResolvedValue(devices),
    } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
    runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    cloudBackgroundApi: {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi.fn().mockResolvedValue([devices[1]]),
      listRuntimeWork: vi.fn().mockImplementation(async () => readWork()),
    },
  })
}

function createTurnFileChanges(): TurnFileChangesSummary {
  return {
    version: 1,
    status: 'active',
    artifact_id: 'artifact-1',
    device_id: 'device-1',
    workspace_path: '/workspace/project-alpha',
    file_count: 1,
    additions: 6,
    deletions: 4,
    files: [
      {
        old_path: null,
        path: 'wework/src/features/workbench/WorkbenchProvider.tsx',
        change_type: 'modified',
        additions: 6,
        deletions: 4,
        binary: false,
      },
    ],
    reverted_at: null,
  }
}

const LOCAL_IMAGE_ATTACHMENT_PATH = '/Users/me/.wework/workspace/attachments/draft/-45/photo.png'

function createImageAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: 45,
    filename: 'photo.png',
    file_size: 1200,
    mime_type: 'image/png',
    status: 'ready',
    file_extension: '.png',
    created_at: '2026-05-27T00:00:00.000Z',
    ...overrides,
  }
}

function createLocalImageAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return createImageAttachment({
    id: -45,
    local_path: LOCAL_IMAGE_ATTACHMENT_PATH,
    local_preview_url: LOCAL_IMAGE_ATTACHMENT_PATH,
    ...overrides,
  })
}

function keyedForkTransport(
  forkRuntimeTask: RuntimeTaskForkTransport['forkRuntimeTask']
): RuntimeTaskForkTransport {
  return {
    forkRuntimeTask,
    forkRuntimeTaskWithReceipt: forkRuntimeTask,
    supportsTurnReceipts: true,
  }
}

const turnForkDispatchMethods = ['runtime.tasks.fork_at_turn', 'runtime.tasks.fork_at_turn_keyed']

function createRuntimeWorkApiMock(overrides: Record<string, unknown> = {}) {
  const api = {
    prepareRuntimeModel: vi.fn().mockResolvedValue(true),
    listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork()),
    upsertDeviceWorkspace: vi.fn(),
    prepareDeviceWorkspace: vi.fn(),
    getRuntimeTranscript: vi.fn(async (address: RuntimeTaskAddress) => ({
      taskId: address.taskId,
      workspacePath: '/workspace/project-alpha',
      runtime: 'claude_code',
      messages: [],
    })),
    sendRuntimeMessage: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    }),
    interruptAndSendRuntimeMessage: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    }),
    compactRuntimeTask: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    }),
    editLastUserMessage: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    }),
    guideRuntimeTask: vi.fn().mockResolvedValue({
      accepted: true,
      success: true,
      taskId: 'runtime-a',
      guidanceId: 'guide-1',
    }),
    openRuntimeWorkspace: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
      workspacePath: '/workspace/direct-codex',
      runtime: 'codex',
    }),
    upsertLocalRuntimeProject: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
      projectKey: 'multi-project',
      name: 'web',
      roots: ['/workspace/web', '/workspace/api'],
      runtime: 'codex',
    }),
    renameRuntimeWorkspace: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
    }),
    removeRuntimeWorkspace: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
    }),
    syncRuntimeRemoteProjects: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
    }),
    activateRuntimeProject: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
    }),
    deleteWorktree: vi.fn().mockResolvedValue({ success: true }),
    getImNotificationSettings: vi.fn().mockResolvedValue({
      global: { enabled: false, sessionKey: null, session: null },
      runtimeTaskSubscriptions: [],
    }),
    updateGlobalImNotification: vi.fn(),
    subscribeRuntimeTaskNotifications: vi.fn(),
    unsubscribeRuntimeTaskNotifications: vi.fn(),
    archiveRuntimeTask: vi.fn(),
    archiveConversation: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
    }),
    archiveProjectConversations: vi.fn().mockResolvedValue({
      accepted: true,
      requestedCount: 1,
      acceptedCount: 1,
      results: [],
    }),
    archiveAllConversations: vi.fn().mockResolvedValue({
      accepted: true,
      requestedCount: 1,
      acceptedCount: 1,
      results: [],
    }),
    cancelRuntimeTask: vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    }),
    revertRuntimeFileChanges: vi.fn().mockResolvedValue({
      fileChanges: {
        ...createTurnFileChanges(),
        status: 'reverted',
        reverted_at: '2026-06-05T00:00:00.000Z',
      },
    }),
    createRuntimeTask: vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
      taskId: 'runtime-created',
      workspacePath: '/workspace/project-alpha',
      runtime: 'claude_code',
    }),
    getRuntimeGoal: vi.fn().mockResolvedValue({
      accepted: true,
      goal: null,
    }),
    setRuntimeGoal: vi.fn().mockImplementation(request =>
      Promise.resolve({
        accepted: true,
        goal: createRuntimeGoal({
          objective: request.objective ?? '现有目标',
          status: request.status ?? 'active',
        }),
      })
    ),
    clearRuntimeGoal: vi.fn().mockResolvedValue({
      accepted: true,
      goal: null,
    }),
    forkRuntimeTask: vi.fn(),
    async resolveRuntimeTaskForkTransport() {
      return keyedForkTransport(this.forkRuntimeTask)
    },
    ...overrides,
  }
  const getRuntimeTranscript = api.getRuntimeTranscript as (
    request: RuntimeTranscriptRequest,
    options?: { signal?: AbortSignal }
  ) => Promise<RuntimeTranscriptResponse>
  api.getRuntimeTranscript = vi.fn(
    async (request: RuntimeTranscriptRequest, options?: { signal?: AbortSignal }) =>
      withCanonicalTranscriptTurns(await getRuntimeTranscript(request, options))
  )
  return api
}

function withCanonicalTranscriptTurns(
  transcript: RuntimeTranscriptResponse
): RuntimeTranscriptResponse {
  if (Array.isArray(transcript.turns)) return transcript
  return {
    ...transcript,
    turns: canonicalTranscriptTurnsFromMessages(transcript.messages ?? []),
  }
}

function canonicalTranscriptTurnsFromMessages(
  messages: NormalizedRuntimeMessage[]
): RuntimeTranscriptTurn[] {
  const turns: RuntimeTranscriptTurn[] = []
  const turnsById = new Map<string, RuntimeTranscriptTurn>()
  let pendingUsers: NormalizedRuntimeMessage[] = []

  const getTurn = (turnId: string) => {
    const existing = turnsById.get(turnId)
    if (existing) return existing
    const turn: RuntimeTranscriptTurn = {
      id: turnId,
      items: [],
      status: 'done',
      runtimeStatus: 'done',
    }
    turnsById.set(turnId, turn)
    turns.push(turn)
    return turn
  }

  const appendUser = (turn: RuntimeTranscriptTurn, message: NormalizedRuntimeMessage) => {
    const clientUserMessageId = message.clientUserMessageId ?? message.id
    if (
      typeof message.messageIndex === 'number' &&
      (turn.messageIndex === undefined ||
        turn.messageIndex === null ||
        message.messageIndex < turn.messageIndex)
    ) {
      turn.messageIndex = message.messageIndex
    }
    turn.items.push({
      id: clientUserMessageId,
      type: 'user_message',
      message: {
        ...message,
        clientUserMessageId,
        subtaskId: turn.id,
        turnId: turn.id,
      },
    })
  }

  for (const message of messages) {
    const explicitTurnId = message.turnId ?? message.subtaskId
    if (message.role === 'user' && explicitTurnId === undefined) {
      pendingUsers.push(message)
      continue
    }

    const turnId = String(explicitTurnId ?? `fixture-turn:${message.id}`)
    const turn = getTurn(turnId)
    if (
      typeof message.messageIndex === 'number' &&
      (turn.messageIndex === undefined ||
        turn.messageIndex === null ||
        message.messageIndex < turn.messageIndex)
    ) {
      turn.messageIndex = message.messageIndex
    }
    pendingUsers.forEach(user => appendUser(turn, user))
    pendingUsers = []

    if (message.role === 'user') {
      appendUser(turn, message)
      continue
    }
    if (message.role !== 'assistant') continue

    if (message.content) {
      turn.items.push({
        id: message.id,
        type: 'assistant_text',
        content: message.content,
        createdAt: message.createdAt,
      })
    }
    for (const block of message.blocks ?? []) {
      if (!block.id) continue
      turn.items.push({
        id: String(block.id),
        type: 'block',
        block:
          block.createdAt !== undefined || block.created_at !== undefined
            ? block
            : {
                ...block,
                createdAt: Date.parse(message.createdAt ?? new Date().toISOString()),
              },
      })
    }
    turn.status = message.status ?? 'done'
    turn.runtimeStatus = message.runtimeStatus ?? message.status ?? 'done'
    turn.completedAt = message.completedAt
    turn.error = message.error
    turn.errorType = message.errorType
    turn.stoppedNotice = message.stoppedNotice
    turn.fileChanges = message.fileChanges
  }

  for (const user of pendingUsers) {
    appendUser(getTurn(`fixture-turn:${user.id}`), user)
  }
  return turns
}

function createLocalSidebarIdentityMock() {
  return vi.fn().mockResolvedValue({
    deviceId: 'local-device',
    runtimeInstanceId: 'local-runtime',
    provenance: 'local-ipc',
  })
}

function createWorkbenchServices(overrides: Partial<WorkbenchServices> = {}): WorkbenchServices {
  const base = {
    teamApi: {
      listTeams: vi.fn().mockResolvedValue([]),
    },
    modelApi: { listModels: vi.fn().mockResolvedValue({ data: [] }) },
    skillApi: {
      listSkills: vi.fn().mockResolvedValue([]),
      getTeamSkills: vi.fn().mockResolvedValue({ skills: [], preload_skills: [] }),
    },
    projectApi: {
      listProjects: vi.fn().mockResolvedValue({ items: [createProject()] }),
      getProject: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      deleteProject: vi.fn(),
    },
    taskApi: {
      getTurnFileChangesDiff: vi.fn(),
      revertTurnFileChanges: vi.fn(),
    },
    deviceApi: {
      listDevices: vi.fn().mockResolvedValue([createDevice()]),
      getHomeDirectory: vi.fn(),
      getProjectWorkspaceRoot: vi.fn(),
      listDirectories: vi.fn(),
      createDirectory: vi.fn(),
      executeCommand: vi.fn(),
      upgradeDevice: vi.fn(),
      listSkills: vi.fn().mockResolvedValue([]),
    },
    runtimeWorkApi: createRuntimeWorkApiMock(),
    chatStream: {
      subscribe: vi.fn(() => vi.fn()),
    },
  } as unknown as WorkbenchServices

  return {
    ...base,
    ...overrides,
    projectApi: { ...base.projectApi, ...overrides.projectApi },
    taskApi: { ...base.taskApi, ...overrides.taskApi },
    deviceApi: { ...base.deviceApi, ...overrides.deviceApi },
    chatStream: { ...base.chatStream, ...overrides.chatStream },
  } as WorkbenchServices
}

function renderWorkbench(
  children: React.ReactNode,
  services = createWorkbenchServices(),
  cloud: Partial<CloudConnectionContextValue> = {}
) {
  const cloudConnectionValue: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    isConnected: false,
    serviceKey: 'test-disconnected',
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
    ...cloud,
  }
  return render(
    <CloudConnectionContext.Provider value={cloudConnectionValue}>
      <WorkbenchProvider
        taskRouteActive
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
      >
        <WorkbenchProbeSessionProvider>{children}</WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    </CloudConnectionContext.Provider>
  )
}

function renderWorkbenchWithLifecycleCoordinator(
  children: React.ReactNode,
  services = createWorkbenchServices()
) {
  const cloudConnectionValue: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    isConnected: false,
    serviceKey: 'test-disconnected',
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
  const lifecycleStore = new RuntimeTaskLifecycleStore('test')
  const subscribers = new Set<ChatStreamHandlers>()
  let unsubscribeUpstream: (() => void) | null = null
  const dispatcher = new Proxy<ChatStreamHandlers>(
    {},
    {
      get: (_, property) => {
        if (property === 'scope') return undefined
        return (payload: unknown) => {
          for (const handlers of subscribers) {
            const callback = handlers[property as keyof ChatStreamHandlers]
            if (typeof callback === 'function') {
              ;(callback as (value: unknown) => void)(payload)
            }
          }
        }
      },
    }
  )
  const coordinatedServices: WorkbenchServices = {
    ...services,
    chatStream: {
      ...services.chatStream,
      subscribe: handlers => {
        subscribers.add(handlers)
        unsubscribeUpstream ??= services.chatStream.subscribe(dispatcher)
        return () => {
          subscribers.delete(handlers)
          if (subscribers.size === 0) {
            unsubscribeUpstream?.()
            unsubscribeUpstream = null
          }
        }
      },
    },
  }
  const lifecycleOwner = renderRuntimeTaskLifecycle({
    services: coordinatedServices,
    store: lifecycleStore,
  })
  const view = render(
    <CloudConnectionContext.Provider value={cloudConnectionValue}>
      <WorkbenchProvider
        taskRouteActive
        lifecycleStore={lifecycleStore}
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={coordinatedServices}
      >
        <WorkbenchProbeSessionProvider>{children}</WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    </CloudConnectionContext.Provider>
  )
  return {
    ...view,
    lifecycleStore,
    unmount: () => {
      lifecycleOwner.unmount()
      view.unmount()
    },
  }
}

function renderWorkbenchForUser(
  children: React.ReactNode,
  user: User,
  services = createWorkbenchServices()
) {
  const cloudConnectionValue: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    isConnected: false,
    serviceKey: 'test-disconnected',
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
  return render(
    <CloudConnectionContext.Provider value={cloudConnectionValue}>
      <WorkbenchProvider taskRouteActive user={user} services={services}>
        <WorkbenchProbeSessionProvider>{children}</WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    </CloudConnectionContext.Provider>
  )
}

function renderStrictWorkbench(children: React.ReactNode, services = createWorkbenchServices()) {
  const cloudConnectionValue: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    isConnected: false,
    serviceKey: 'test-disconnected',
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
  return render(
    <CloudConnectionContext.Provider value={cloudConnectionValue}>
      <StrictMode>
        <WorkbenchProvider user={{ id: 1, user_name: 'alice', email: 'a@b.c' }} services={services}>
          {children}
        </WorkbenchProvider>
      </StrictMode>
    </CloudConnectionContext.Provider>
  )
}

function renderWorkbenchWithDefaultServices(children: React.ReactNode) {
  const cloudConnectionValue: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    isConnected: false,
    serviceKey: 'test-disconnected',
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }

  return render(
    <CloudConnectionContext.Provider value={cloudConnectionValue}>
      <WorkbenchProvider taskRouteActive user={LOCAL_USER}>
        <WorkbenchProbeSessionProvider>{children}</WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    </CloudConnectionContext.Provider>
  )
}

function hasRuntimeStreamHandler(handlers: ChatStreamHandlers): boolean {
  return Boolean(
    !handlers.scope &&
    (handlers.onChatStart ||
      handlers.onChatChunk ||
      handlers.onChatDone ||
      handlers.onChatError ||
      handlers.onBlockCreated ||
      handlers.onBlockUpdated)
  )
}

type WorkbenchProbeSessionValue = {
  workbench: ReturnType<typeof useWorkbench>
  paneSession: ReturnType<typeof useWorkbenchPaneSession>
  currentRuntimeTask: RuntimeTaskAddress | null
}

const WorkbenchProbeSessionContext = createContext<WorkbenchProbeSessionValue | null>(null)

function WorkbenchProbeSessionProvider({ children }: { children: React.ReactNode }) {
  const workbench = useWorkbench()
  const { state: workbenchState } = workbench
  const currentRuntimeTask = workbenchState.currentRuntimeTask

  return (
    <WorkbenchProbePaneSession
      key={getWorkbenchPaneKey({
        currentRuntimeTask,
        currentProject: workbenchState.currentProject,
        standaloneChatKey: workbenchState.standaloneChatKey,
      })}
      workbench={workbench}
      currentRuntimeTask={currentRuntimeTask}
    >
      {children}
    </WorkbenchProbePaneSession>
  )
}

function WorkbenchProbePaneSession({
  children,
  workbench,
  currentRuntimeTask,
}: {
  children: React.ReactNode
  workbench: ReturnType<typeof useWorkbench>
  currentRuntimeTask: RuntimeTaskAddress | null
}) {
  const paneSession = useWorkbenchPaneSession({
    currentRuntimeTask,
  })

  return (
    <WorkbenchProbeSessionContext.Provider value={{ workbench, paneSession, currentRuntimeTask }}>
      {children}
    </WorkbenchProbeSessionContext.Provider>
  )
}

function useWorkbenchProbeSession() {
  const value = useContext(WorkbenchProbeSessionContext)
  if (!value) {
    throw new Error('useWorkbenchProbeSession must be used within WorkbenchProbeSessionProvider')
  }
  return value
}

function BootstrapProbe() {
  const workbench = useWorkbench()
  return (
    <div>
      <span data-testid="boot-state">
        {workbench.state.isBootstrapping ? 'loading' : workbench.state.user?.user_name}
      </span>
      <span data-testid="startup-ready">{workbench.isStartupReady ? 'ready' : 'loading'}</span>
      <span data-testid="project-count">{workbench.state.projects.length}</span>
      <span data-testid="runtime-total">{workbench.state.runtimeWork?.totalTasks ?? 0}</span>
      <span data-testid="device-ids">
        {workbench.state.devices.map(device => device.device_id).join('|')}
      </span>
      <button type="button" onClick={() => void workbench.refreshDevices()}>
        Refresh devices
      </button>
      <button type="button" onClick={() => void workbench.refreshWorkLists()}>
        Refresh work lists
      </button>
      <button type="button" onClick={() => workbench.projectChat.requestCatalogs?.()}>
        Load task composer catalogs
      </button>
    </div>
  )
}

function RuntimeTaskPinProbe() {
  const workbench = useWorkbench()
  const [error, setError] = useState('')
  const task = workbench.state.runtimeWork?.projects[0]?.deviceWorkspaces[0]?.tasks[0]
  const automationTaskIds = buildAutomationTaskOptions(workbench.state.runtimeWork).map(
    option => option.address.taskId
  )

  return (
    <div>
      <span data-testid="runtime-task-pin-state">{task?.pinned ? 'pinned' : 'unpinned'}</span>
      <span data-testid="automation-task-options">{automationTaskIds.join('|') || 'none'}</span>
      <span data-testid="runtime-task-pin-error">{error}</span>
      <button
        type="button"
        data-testid="pin-runtime-task"
        onClick={() =>
          void workbench
            .setRuntimeTaskPinned({
              deviceId: 'state-device',
              threadId: 'thread-a',
              pinned: true,
            })
            .catch(() => setError('failed'))
        }
      >
        pin runtime task
      </button>
      <button
        type="button"
        data-testid="unpin-runtime-task"
        onClick={() =>
          void workbench
            .setRuntimeTaskPinned({
              deviceId: 'state-device',
              threadId: 'thread-a',
              pinned: false,
            })
            .catch(() => setError('failed'))
        }
      >
        unpin runtime task
      </button>
    </div>
  )
}

function RuntimeTaskForkProbe({
  onForkSettled,
  turnFork = false,
  sourceTaskId = 'runtime-a',
  forkModelName = 'fork-model',
}: {
  onForkSettled: (created: boolean) => void
  turnFork?: boolean
  sourceTaskId?: string
  forkModelName?: string
}) {
  const workbench = useWorkbench()
  const { forkTurn, forkRecoveryDialog, forkRecoveryNotice } = useRuntimeTaskTurnFork({
    scopeKey: workbench.state.currentRuntimeTask?.taskId ?? 'none',
    enabled: turnFork,
    forkCurrentRuntimeTask: workbench.forkCurrentRuntimeTask,
    onError: () => onForkSettled(false),
  })
  const requestTurnFork = (lastTurnId: string, replyPreview: string) => {
    if (!workbench.state.currentRuntimeTask) return
    void forkTurn(
      {
        source: workbench.state.currentRuntimeTask,
        target: {
          deviceId: 'device-1',
          workspacePath: '/workspace/project-alpha',
        },
        lastTurnId,
        modelSelection: { modelName: forkModelName, modelType: 'runtime' },
      },
      replyPreview
    )
  }

  return (
    <div>
      <span data-testid="fork-current-runtime-task">
        {workbench.state.currentRuntimeTask?.taskId ?? 'none'}
      </span>
      <span data-testid="fork-current-project">{workbench.state.currentProject?.id ?? 'none'}</span>
      <span data-testid="fork-setup-error">{workbench.projectChat.composerError}</span>
      <span data-testid="fork-runtime-task-titles">
        {workbench.state.runtimeWork?.projects
          .flatMap(project => project.deviceWorkspaces)
          .flatMap(workspace => workspace.tasks)
          .map(
            task =>
              `${task.taskId}:${task.title}:${task.optimistic === true ? 'optimistic' : 'resolved'}`
          )
          .join('|') ?? 'none'}
      </span>
      <span data-testid="fork-runtime-task-models">
        {workbench.state.runtimeWork?.projects
          .flatMap(project => project.deviceWorkspaces)
          .flatMap(workspace => workspace.tasks)
          .map(task => `${task.taskId}:${task.modelSelection?.modelName ?? 'none'}`)
          .join('|') ?? 'none'}
      </span>
      <button
        type="button"
        data-testid="open-fork-source"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: sourceTaskId,
          })
        }
      >
        open fork source
      </button>
      <button
        type="button"
        data-testid="fork-current-runtime-task-action"
        onClick={() => {
          if (turnFork && workbench.state.currentRuntimeTask) {
            requestTurnFork('completed-turn', 'First completed reply')
            return
          }
          void workbench
            .forkCurrentRuntimeTask({
              deviceId: 'device-1',
              workspacePath: '/workspace/project-alpha',
            })
            .then(
              () => onForkSettled(true),
              () => onForkSettled(false)
            )
        }}
      >
        fork current runtime task
      </button>
      {turnFork && (
        <button
          type="button"
          data-testid="fork-second-turn-action"
          onClick={() => requestTurnFork('second-turn', 'Second completed reply')}
        >
          fork second completed turn
        </button>
      )}
      {forkRecoveryDialog}
      {forkRecoveryNotice}
    </div>
  )
}

function CloudWorkStatusProbe() {
  const { cloudWorkStatus } = useWorkbench()
  return (
    <div>
      <span data-testid="cloud-work-availability">{cloudWorkStatus.availability}</span>
      <span data-testid="cloud-work-devices-check">{cloudWorkStatus.checks.devices}</span>
      <span data-testid="cloud-work-error">{cloudWorkStatus.error ?? ''}</span>
    </div>
  )
}

function DeviceStatusProbe() {
  const workbench = useWorkbench()
  return <span data-testid="device-status">{workbench.state.devices[0]?.status ?? 'missing'}</span>
}

function DeviceSlotProbe() {
  const device = useWorkbench().state.devices[0]
  return (
    <span data-testid="device-slot">
      {device
        ? `${device.slot_used ?? 0}/${device.slot_max ?? 0}:${device.running_tasks?.[0]?.task_id ?? 'none'}`
        : 'missing'}
    </span>
  )
}

function RuntimeRunningTasksProbe() {
  const lifecycle = useRuntimeTaskLifecycleStoreSnapshot()
  const runningTaskIds = [...lifecycle.runningTaskKeys].map(key => key.split('\0')[1])
  return <span data-testid="runtime-running-task-ids">{runningTaskIds.join('|') || 'none'}</span>
}

const TOP_LEVEL_STREAM_ADDRESS: RuntimeTaskAddress = {
  deviceId: 'device-1',
  workspacePath: '/workspace/project-alpha',
  taskId: 'runtime-a',
}
const EPHEMERAL_STREAM_ADDRESS: RuntimeTaskAddress = {
  ...TOP_LEVEL_STREAM_ADDRESS,
  runtime: 'codex',
}

function RuntimeTopLevelStreamLifecycleProbe() {
  const { subscribeRuntimeTaskStream } = useWorkbench()
  const retainOwner = useContext(WorkbenchOwnerLeaseContext)
  const store = useRuntimeTaskLifecycleStore()
  const subscribe = useCallback(
    (listener: () => void) => {
      const releaseOwner = retainOwner?.()
      const stopLifecycle = store.subscribe(listener)
      const stopStream = subscribeRuntimeTaskStream(TOP_LEVEL_STREAM_ADDRESS, {
        onMessageAction: () => undefined,
      })
      return () => {
        stopStream()
        stopLifecycle()
        releaseOwner?.()
      }
    },
    [store, subscribeRuntimeTaskStream, retainOwner]
  )
  const snapshot = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
  const lifecycle = store.selectTask(snapshot, TOP_LEVEL_STREAM_ADDRESS)

  return (
    <span data-testid="top-level-runtime-stream-lifecycle">
      {lifecycle?.derived.isRunning ? 'running' : 'idle'}:{lifecycle?.turn.phase ?? 'missing'}
    </span>
  )
}

function EphemeralRuntimeLifecycleProbe() {
  const workbench = useWorkbench()

  return (
    <button type="button" onClick={() => void workbench.openRuntimeTask(EPHEMERAL_STREAM_ADDRESS)}>
      open ephemeral runtime
    </button>
  )
}

function RemoteRuntimeCacheProbe() {
  const runtimeWork = useWorkbench().state.runtimeWork
  const workspaces = runtimeWork?.projects.flatMap(project => project.deviceWorkspaces) ?? []
  return (
    <div>
      <span data-testid="cached-runtime-project-names">
        {runtimeWork?.projects.map(project => project.project.name).join('|') ?? ''}
      </span>
      <span data-testid="cached-runtime-task-titles">
        {workspaces.flatMap(workspace => workspace.tasks.map(task => task.title)).join('|')}
      </span>
      <span data-testid="cached-runtime-workspace-availability">
        {workspaces.map(workspace => String(workspace.available)).join('|')}
      </span>
      <span data-testid="cached-runtime-device-names">
        {workspaces.map(workspace => workspace.deviceName).join('|')}
      </span>
    </div>
  )
}

function ScopedDraftText({ store, scope }: { store: ScopedDraftStore; scope: string }) {
  const draft = useScopedDraft(store, scope)
  return draft.value
}

function PluginTrialInputProbe({ testId }: { testId: string }) {
  const { paneSession } = useWorkbenchProbeSession()
  return (
    <span data-testid={testId}>
      {<ScopedDraftText store={paneSession.draftStore} scope={paneSession.scopeKey} />}
    </span>
  )
}

function ProjectSendProbe({
  prepareRuntimeTask,
  onPreparedEnvironmentOptimisticOpen,
}: {
  prepareRuntimeTask?: (
    address: RuntimeTaskAddress
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
  onPreparedEnvironmentOptimisticOpen?: (address: RuntimeTaskAddress) => void
} = {}) {
  const { workbench, paneSession, currentRuntimeTask } = useWorkbenchProbeSession()
  const taskLifecycle = useRuntimeTaskLifecycle(currentRuntimeTask)
  const imageAttachment = createImageAttachment()
  const localImageAttachment = createLocalImageAttachment()
  const currentRuntimeTaskSummary = findRuntimeTask(workbench.state.runtimeWork, currentRuntimeTask)
  const currentModelSelection =
    currentRuntimeTaskSummary?.modelSelection ??
    modelSelectionFromRuntimeHandle(currentRuntimeTask?.runtimeHandle)
  const backgroundRuntimeTaskModelSelection =
    workbench.projectChat.resolveRuntimeTaskModelSelection({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    })

  return (
    <div>
      <span data-testid="current-runtime-task-address">
        {currentRuntimeTask
          ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
          : 'none'}
      </span>
      <span data-testid="background-runtime-task-model">
        {backgroundRuntimeTaskModelSelection.selectedModel?.name ?? 'none'}
      </span>
      <span data-testid="current-project-name">
        {workbench.state.currentProject?.name ?? 'none'}
      </span>
      <span data-testid="project-execution-mode">{workbench.projectExecutionMode}</span>
      <span data-testid="standalone-workspace-path">
        {workbench.state.standaloneWorkspacePath ?? 'none'}
      </span>
      <span data-testid="standalone-device-id">{workbench.state.standaloneDeviceId ?? 'none'}</span>
      <span data-testid="current-project-device-id">
        {workbench.state.currentProject?.config?.execution?.deviceId ??
          workbench.state.currentProject?.config?.device_id ??
          'none'}
      </span>
      <span data-testid="standalone-chat-key">{workbench.state.standaloneChatKey}</span>
      <span data-testid="composer-input">
        {<ScopedDraftText store={paneSession.draftStore} scope={paneSession.scopeKey} />}
      </span>
      <span data-testid="project-browser-annotation-command">
        {paneSession.browserAnnotationCommand
          ? `${paneSession.browserAnnotationCommand.sequence}:${paneSession.browserAnnotationCommand.reason}`
          : 'none'}
      </span>
      <span data-testid="trial-plugin-app">
        {workbench.projectChat.trialPluginApp?.pluginKey ?? 'none'}
      </span>
      <span data-testid="message-contents">
        {paneSession.messages.map(message => message.content).join('|')}
      </span>
      <span data-testid="message-roles">
        {paneSession.messages.map(message => `${message.role}:${message.content}`).join('|')}
      </span>
      <span data-testid="message-goal-flags">
        {paneSession.messages
          .filter(message => message.runtimeGoalRequest === true)
          .map(message => `goal:${message.content}`)
          .join('|') || 'none'}
      </span>
      <span data-testid="goal-objective">{paneSession.goal?.objective ?? 'none'}</span>
      <span data-testid="goal-draft-active">
        {paneSession.goalDraftActive ? 'active' : 'inactive'}
      </span>
      <span data-testid="project-collaboration-mode">
        {workbench.projectChat.selectedModelOptions.collaborationMode ?? 'default'}
      </span>
      <span data-testid="project-selected-model">
        {workbench.projectChat.selectedModel?.name ?? 'none'}
      </span>
      <span data-testid="project-reasoning-effort">
        {workbench.projectChat.selectedModelOptions.reasoning ?? 'none'}
      </span>
      <span data-testid="runtime-context-window">
        {workbench.projectChat.contextUsage?.modelContextWindow ?? 'none'}
      </span>
      <span data-testid="project-model-names">
        {workbench.projectChat.models.map(model => model.name).join('|')}
      </span>
      <span data-testid="runtime-task-model-selection">
        {currentModelSelection
          ? [
              currentModelSelection.modelName,
              currentModelSelection.modelType ?? '',
              currentModelSelection.options?.collaborationMode ?? '',
            ].join(':')
          : 'none'}
      </span>
      <span data-testid="current-runtime-handle-model-selection">
        {modelSelectionFromRuntimeHandle(currentRuntimeTask?.runtimeHandle)?.modelName ?? 'none'}
      </span>
      <span data-testid="runtime-project-order">
        {workbench.state.runtimeWork?.projects
          .map(projectWork => projectWork.project.name)
          .join('|') ?? ''}
      </span>
      <span data-testid="runtime-project-count">
        {workbench.state.runtimeWork?.projects.length ?? 0}
      </span>
      <span data-testid="runtime-chat-workspaces">
        {workbench.state.runtimeWork?.chats.map(workspace => workspace.workspacePath).join('|') ??
          ''}
      </span>
      <span data-testid="runtime-task-titles">
        {workbench.state.runtimeWork?.projects
          .flatMap(projectWork =>
            projectWork.deviceWorkspaces.flatMap(workspace =>
              workspace.tasks.map(task => task.title)
            )
          )
          .join('|') ?? ''}
      </span>
      <span data-testid="runtime-task-statuses">
        {workbench.state.runtimeWork?.projects
          .flatMap(projectWork =>
            projectWork.deviceWorkspaces.flatMap(workspace =>
              workspace.tasks.map(task => task.status ?? 'none')
            )
          )
          .join('|') ?? ''}
      </span>
      <span data-testid="current-created-runtime-task-running">
        {taskLifecycle?.derived.isRunning ? 'running' : 'idle'}
      </span>
      <span data-testid="runtime-task-errors">
        {workbench.state.runtimeWork?.projects
          .flatMap(projectWork =>
            projectWork.deviceWorkspaces.flatMap(workspace =>
              workspace.tasks.map(task => task.error ?? '')
            )
          )
          .join('|') ?? ''}
      </span>
      <span data-testid="project-attachment-count">{workbench.projectChat.attachments.length}</span>
      <span data-testid="workbench-error">{workbench.state.error ?? ''}</span>
      <span data-testid="pane-session-error">{paneSession.error ?? ''}</span>
      <span data-testid="sending-state">{paneSession.sending ? 'sending' : 'idle'}</span>
      <span data-testid="pane-busy">{paneSession.status.isBusy ? 'busy' : 'idle'}</span>
      <span data-testid="pane-waiting">
        {paneSession.status.isWaitingForAssistantIndicator ? 'waiting' : 'idle'}
      </span>
      <button type="button" onClick={() => workbench.selectProjectWorkspace(7, null)}>
        select project
      </button>
      <button type="button" onClick={() => workbench.selectProject(null)}>
        clear project
      </button>
      <button type="button" onClick={() => workbench.startNewChat()}>
        start new chat
      </button>
      <button
        type="button"
        onClick={() => {
          if (currentRuntimeTask) void workbench.archiveRuntimeTask(currentRuntimeTask)
        }}
      >
        archive current runtime task
      </button>
      <button type="button" onClick={() => workbench.startNewProjectChat(7)}>
        start new project chat
      </button>
      <button type="button" onClick={() => workbench.startStandaloneChat()}>
        start standalone chat
      </button>
      <button type="button" onClick={() => workbench.selectStandaloneDevice('device-1')}>
        select standalone device
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          })
        }
      >
        open project runtime task
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace('device-1', '/workspace/direct-codex')
        }
      >
        open standalone workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace('device-1', '/workspace/web', undefined, [
            '/workspace/web',
            '/workspace/api',
          ])
        }
      >
        open multi-root workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace('device-1', '/workspace/product', 'Product', [
            '/workspace/product',
          ])
        }
      >
        create named local project
      </button>
      <button
        type="button"
        onClick={() => {
          const deviceId = workbench.state.standaloneDeviceId
          const workspacePath = workbench.state.standaloneWorkspacePath
          if (!deviceId || !workspacePath) return
          void workbench.removeProject(
            runtimeProjectUiId({
              key: standaloneRuntimeProjectKey(workspacePath),
              stateDeviceId: deviceId,
              name: workspacePath,
            })
          )
        }}
      >
        remove standalone workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace(
            'device-1',
            '/workspace/direct-codex',
            'Direct Codex'
          )
        }
      >
        open labeled standalone workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace(
            'local-device',
            '/workspace/cli-codex',
            'CLI Project'
          )
        }
      >
        open cli local-device workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace(
            'device-cloud',
            '/workspace/cloud',
            'Cloud Workspace'
          )
        }
      >
        open cloud standalone workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openStandaloneWorkspace('device-local', '/workspace/cloud', 'Cloud Repo')
        }
      >
        open local workspace over cloud path
      </button>
      <button type="button" onClick={() => paneSession.setInput('修复 CI')}>
        set input
      </button>
      <button type="button" onClick={() => void paneSession.setCurrentGoal()}>
        set goal
      </button>
      <button type="button" onClick={paneSession.cancelGoalDraft}>
        cancel goal draft
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.setSelectedModelOption('collaborationMode', 'plan')}
      >
        enable plan mode
      </button>
      <button
        type="button"
        onClick={() => {
          const model = workbench.projectChat.models.find(item => item.name === 'override-model')
          if (model) workbench.projectChat.setSelectedModel(model)
        }}
      >
        select override model
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.setSelectedModelOption('reasoning', 'high')}
      >
        set high reasoning
      </button>
      <button
        type="button"
        onClick={() => {
          workbench.projectChat.setSelectedModelOption('collaborationMode', 'plan')
          void paneSession.send()
        }}
      >
        enable plan and send
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.addExistingAttachment(imageAttachment)}
      >
        add image attachment
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.addExistingAttachment(localImageAttachment)}
      >
        add local image attachment
      </button>
      <button type="button" onClick={() => void paneSession.send()}>
        send
      </button>
      <button
        type="button"
        onClick={() =>
          void paneSession.send(undefined, {
            runtime: 'claude_code',
            runtimeExecutablePath: '/tmp/claude',
            modelSelection: {
              modelName: 'local-model:claude-test',
              modelType: 'runtime',
              options: { reasoning: 'high' },
            },
          })
        }
      >
        send with claude runtime
      </button>
      <button
        type="button"
        onClick={() => void paneSession.send(undefined, { cloudProjectId: '841738010351776815' })}
      >
        send with project space
      </button>
      <button
        type="button"
        onClick={() =>
          void paneSession.send(undefined, {
            cloudProjectId: '841738010351776815',
            origin: {
              type: 'board_task',
              cloudProjectId: '841738010351776815',
              loopItemId: 'ISSUE-1',
              projectStore: 'backend',
            },
          })
        }
      >
        send goal with project space
      </button>
      <button
        type="button"
        onClick={() => {
          const project =
            workbench.state.currentProject ??
            workbench.state.projects.find(candidate => candidate.id === 7)
          if (!project) return
          void workbench.createProjectRuntimeTask('修复 CI', {
            project,
            deviceWorkspaceId: 23,
            runtime: 'codex',
            optimisticUserMessage: {
              id: 'board-user-message-1',
              role: 'user',
              content: '修复 CI',
              status: 'done',
            },
            prepareRuntimeTask,
          })
        }}
      >
        send with explicit project workspace
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.createProjectRuntimeTask('隔离处理项目 Issue', {
            project: createProject(),
            deviceWorkspaceId: 22,
            workspaceExecution: {
              workspace: { source: 'git_worktree', branch: 'main' },
            },
            runtime: 'codex',
          })
        }
      >
        send worktree with explicit project
      </button>
      <button
        type="button"
        onClick={() => {
          const project =
            workbench.state.currentProject ??
            workbench.state.projects.find(candidate => candidate.id === 7)
          if (!project) return
          void workbench.createProjectRuntimeTask('项目空间边栏聊天', {
            project,
            deviceWorkspaceId: 22,
            workspaceExecution: null,
            runtime: 'codex',
          })
        }}
      >
        send project sidebar chat
      </button>
      <button
        type="button"
        data-testid="send-assigned-team-task"
        onClick={() =>
          void workbench.createProjectRuntimeTask('Run assigned Team', {
            project: null,
            wegentTeamId: 1880,
            modelSelection: null,
            deviceId: 'device-1',
            prepareRuntimeTask,
          })
        }
      >
        send assigned Team task
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.createProjectRuntimeTask('处理项目 Issue', {
            project: null,
            collaborationMode: 'default',
            executionModel: {
              modelId: 'deepseek-v4-pro',
              modelType: 'public',
              modelOptions: {
                weworkCloudModelNamespace: 'default',
                weworkCloudModelResourceUserId: '0',
              },
            },
            taskRequest: {
              schemaVersion: 2,
              runtime: 'codex',
              message: '',
              title: '核对人工交付证据',
              deviceId: 'shared-environment-device',
              workspacePath: '/workspace/prepared-environment',
              execution: {
                workspace: { source: 'git_worktree' },
              },
            },
            onRuntimeTaskOptimisticOpen: onPreparedEnvironmentOptimisticOpen,
          })
        }
      >
        send prepared environment task
      </button>
      <button
        type="button"
        onClick={() => {
          const project =
            workbench.state.currentProject ??
            workbench.state.projects.find(candidate => candidate.id === 7)
          if (!project) return
          void workbench.createProjectRuntimeTask('继承前序工作区', {
            project,
            workspaceSource: {
              deviceId: 'device-1',
              taskId: 'predecessor-task',
              workspacePath: '/workspace/worktrees/predecessor',
            },
            runtime: 'codex',
          })
        }}
      >
        send with inherited workspace
      </button>
      <button
        type="button"
        onClick={() => {
          const project =
            workbench.state.currentProject ??
            workbench.state.projects.find(candidate => candidate.id === 7)
          if (!project) return
          void workbench.createTemporaryRuntimeTask('临时侧边对话', {
            project,
            source: {
              deviceId: 'device-1',
              taskId: 'main-thread-task',
              threadId: 'main-thread',
              workspacePath: '/workspace/worktrees/main-thread',
            },
          })
        }}
      >
        send temporary side chat
      </button>
      <button
        type="button"
        onClick={() => {
          const address = {
            deviceId: 'device-1',
            taskId: 'runtime-b',
            workspacePath: '/workspace/project-alpha',
          }
          window.history.pushState({}, '', buildRuntimeTaskRoute(address))
          void workbench.openRuntimeTask(address)
        }}
      >
        open runtime b
      </button>
      <button type="button" onClick={() => void workbench.refreshWorkLists()}>
        refresh work lists
      </button>
      <MessageList
        messages={paneSession.messages}
        isWaitingForAssistant={paneSession.status.isWaitingForAssistantIndicator}
        onRetryFailedMessage={message => void paneSession.retryFailedMessage(message)}
      />
    </div>
  )
}

function RuntimePaneSendProbe() {
  const workbench = useWorkbench()
  const runtimeTasks = [
    ...(workbench.state.runtimeWork?.projects.flatMap(project =>
      project.deviceWorkspaces.flatMap(workspace => workspace.tasks)
    ) ?? []),
    ...(workbench.state.runtimeWork?.chats.flatMap(workspace => workspace.tasks) ?? []),
  ]
  const runtimeATask = runtimeTasks.find(task => task.taskId === 'runtime-a')

  return (
    <div>
      <span data-testid="current-runtime-task-address">
        {workbench.state.currentRuntimeTask
          ? [
              workbench.state.currentRuntimeTask.deviceId,
              workbench.state.currentRuntimeTask.taskId,
              workbench.state.currentRuntimeTask.workspacePath ?? '',
            ].join(':')
          : 'none'}
      </span>
      <span data-testid="runtime-local-task-count">{runtimeTasks.length}</span>
      <span data-testid="runtime-project-count">
        {workbench.state.runtimeWork?.projects.length ?? 0}
      </span>
      <span data-testid="runtime-local-task-titles">
        {runtimeTasks.map(task => task.title).join('|')}
      </span>
      <span data-testid="runtime-a-task-status">{runtimeATask?.status ?? 'none'}</span>
      <span data-testid="runtime-a-supervisor-last-evaluated">
        {runtimeATask?.supervisor?.lastEvaluatedAt ?? 'none'}
      </span>
      <span data-testid="runtime-pane-standalone-chat-key">
        {workbench.state.standaloneChatKey}
      </span>
      <RuntimePaneStackItem
        key={getWorkbenchPaneKey({
          currentRuntimeTask: workbench.state.currentRuntimeTask,
          currentProject: workbench.state.currentProject,
          standaloneChatKey: workbench.state.standaloneChatKey,
        })}
        pane={{
          currentRuntimeTask: workbench.state.currentRuntimeTask,
          currentProject: workbench.state.currentProject,
          standaloneChatKey: workbench.state.standaloneChatKey,
        }}
      />
    </div>
  )
}

function RuntimePaneStackItem({ pane }: { pane: WorkbenchPaneIdentity }) {
  const workbench = useWorkbench()
  const paneSession = useWorkbenchPaneSession({
    currentRuntimeTask: pane.currentRuntimeTask,
  })

  return (
    <>
      <span data-testid="active-pane-key">
        {pane.currentRuntimeTask
          ? [
              pane.currentRuntimeTask.deviceId,
              pane.currentRuntimeTask.taskId,
              pane.currentRuntimeTask.workspacePath ?? '',
            ].join(':')
          : pane.currentProject
            ? `project:${pane.currentProject.id}`
            : 'standalone'}
      </span>
      <span data-testid="pane-message-roles">
        {paneSession.messages.map(message => `${message.role}:${message.content}`).join('|')}
      </span>
      <span data-testid="pane-goal-objective">{paneSession.goal?.objective ?? 'none'}</span>
      <span data-testid="pane-goal-draft-active">
        {paneSession.goalDraftActive ? 'active' : 'inactive'}
      </span>
      <button type="button" onClick={() => workbench.selectProjectWorkspace(7, 22)}>
        select mapped project workspace
      </button>
      <button type="button" onClick={() => workbench.startNewProjectChat(7)}>
        start new project task
      </button>
      <button type="button" onClick={() => void paneSession.setCurrentGoal()}>
        set pane goal
      </button>
      <button type="button" onClick={() => paneSession.setInput('修复 CI')}>
        set pane input
      </button>
      <button type="button" onClick={() => void paneSession.send()}>
        send pane input
      </button>
      <MessageList
        messages={paneSession.messages}
        isWaitingForAssistant={paneSession.status.isWaitingForAssistantIndicator}
      />
    </>
  )
}

function RuntimePaneSessionIdentityProbe() {
  const [presentationActive, setPresentationActive] = useState(true)
  const [address, setAddress] = useState<RuntimeTaskAddress>({
    deviceId: 'device-1',
    workspacePath: '/workspace/project-alpha',
    taskId: 'runtime-a',
  })
  const paneSession = useWorkbenchPaneSession({ currentRuntimeTask: address, presentationActive })

  return (
    <div>
      <span data-testid="runtime-session-messages">
        {paneSession.messages.map(message => message.content).join('|')}
      </span>
      <span data-testid="runtime-session-turn-statuses">
        {paneSession.turns.map(turn => `${turn.id}:${turn.status}`).join('|')}
      </span>
      <span data-testid="runtime-session-requests">
        {paneSession.messages
          .flatMap(message => message.blocks ?? [])
          .filter(isRequestUserInputBlock)
          .map(block => `${block.id}:${block.status}`)
          .join('|')}
      </span>
      <span data-testid="runtime-session-error">{paneSession.error}</span>
      <button type="button" onClick={() => setPresentationActive(active => !active)}>
        toggle pane presentation
      </button>
      <button type="button" onClick={() => paneSession.setError('local pane event')}>
        publish a pane error
      </button>
      <button
        type="button"
        onClick={() =>
          setAddress({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          })
        }
      >
        rebuild same runtime address
      </button>
    </div>
  )
}

function RuntimePaneAddressHydrationProbe() {
  const [address, setAddress] = useState<RuntimeTaskAddress>({
    deviceId: 'device-1',
    taskId: 'runtime-a',
  })
  const paneSession = useWorkbenchPaneSession({ currentRuntimeTask: address })

  return (
    <div>
      <span data-testid="hydrated-runtime-messages">
        {paneSession.messages.map(message => message.content).join('|')}
      </span>
      <span data-testid="hydrated-runtime-transcript-error">
        {paneSession.transcriptError ?? 'none'}
      </span>
      <span data-testid="hydrated-runtime-goal">{paneSession.goal?.objective ?? 'none'}</span>
      <button
        type="button"
        onClick={() =>
          setAddress({
            deviceId: 'device-1',
            taskId: 'runtime-a',
            runtime: 'codex',
            threadId: 'thread-a',
            workspacePath: '/workspace/project-alpha',
          })
        }
      >
        hydrate runtime address
      </button>
    </div>
  )
}

function RuntimePlanScopeProbe() {
  const { workbench, paneSession } = useWorkbenchProbeSession()
  const runtimeTask = {
    deviceId: 'device-1',
    workspacePath: '/workspace/project-alpha',
    taskId: 'runtime-plan-scope',
  }

  return (
    <div>
      <span data-testid="runtime-plan-scope-task">
        {workbench.state.currentRuntimeTask?.taskId ?? 'none'}
      </span>
      <TaskPlanProgress plan={paneSession.taskPlan} />
      <button type="button" onClick={() => void workbench.openRuntimeTask(runtimeTask)}>
        open runtime plan scope
      </button>
      <button type="button" onClick={workbench.startNewChat}>
        start new plan scope chat
      </button>
    </div>
  )
}

function RuntimeProjectMutationProbe() {
  const workbench = useWorkbench()
  return (
    <div>
      <span data-testid="mutation-project-name">
        {workbench.state.currentProject?.name ?? 'none'}
      </span>
      <span data-testid="mutation-project-order">
        {workbench.state.runtimeWork?.projects
          .map(projectWork => projectWork.project.name)
          .join('|') ?? ''}
      </span>
      <span data-testid="mutation-error">{workbench.state.error ?? ''}</span>
      <button
        type="button"
        onClick={() =>
          void workbench
            .createProject(
              {
                name: 'New Runtime Project',
                description: '',
                config: { mode: 'workspace' },
              },
              { refreshWorkLists: false }
            )
            .then(project =>
              workbench.prepareDeviceWorkspace(
                {
                  projectId: project.id,
                  deviceId: 'device-1',
                  workspacePath: '/workspace/new-runtime-project',
                  action: 'select',
                },
                { refreshWorkLists: false }
              )
            )
        }
      >
        create runtime project
      </button>
      <button type="button" onClick={() => void workbench.updateProjectName(7, 'Hello project')}>
        rename runtime project
      </button>
      <button type="button" onClick={() => void workbench.removeProject(7).catch(() => undefined)}>
        remove runtime project
      </button>
      <button type="button" onClick={() => void workbench.refreshWorkLists()}>
        refresh runtime projects
      </button>
    </div>
  )
}

function ProjectWorkPreferenceProbe() {
  const workbench = useWorkbench()

  return (
    <div>
      <span data-testid="project-work-preference-error">{workbench.state.error ?? ''}</span>
      <span data-testid="current-project-id">{workbench.state.currentProject?.id ?? 'none'}</span>
      <span data-testid="project-execution-mode">{workbench.projectExecutionMode}</span>
      <span data-testid="project-worktree-branch">{workbench.projectWorktreeBranch ?? ''}</span>
      <button type="button" onClick={() => workbench.selectProjectWorkspace(7, 22)}>
        select project 7 workspace 22
      </button>
      <button type="button" onClick={() => workbench.selectProjectWorkspace(7, 23)}>
        select project 7 workspace 23
      </button>
      <button type="button" onClick={() => workbench.selectProjectWorkspace(8, 33)}>
        select project 8
      </button>
      <button type="button" onClick={() => workbench.setProjectExecutionMode('git_worktree')}>
        use worktree
      </button>
      <button type="button" onClick={() => workbench.setProjectExecutionMode('current_workspace')}>
        use local
      </button>
      <button type="button" onClick={() => workbench.setProjectWorktreeBranch('feature/alpha')}>
        select alpha
      </button>
      <button type="button" onClick={() => workbench.setProjectWorktreeBranch('feature/beta')}>
        select beta
      </button>
      <button type="button" onClick={() => void workbench.projectChat.listLocalApps()}>
        list local apps
      </button>
    </div>
  )
}

function ArchiveRuntimeTaskProbe() {
  const workbench = useWorkbench()
  const [lastArchiveResult, setLastArchiveResult] = useState('')
  return (
    <div>
      <span data-testid="workbench-error">{workbench.state.error ?? ''}</span>
      <span data-testid="archive-result">{lastArchiveResult}</span>
      <span data-testid="current-runtime-task">
        {workbench.state.currentRuntimeTask?.taskId ?? ''}
      </span>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-b',
          })
        }
      >
        open runtime b
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/worktrees/9/project-alpha',
            taskId: 'runtime-worktree',
          })
        }
      >
        open archive target
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench
            .archiveRuntimeTask({
              deviceId: 'device-1',
              workspacePath: '/workspace/worktrees/9/project-alpha',
              taskId: 'runtime-worktree',
            })
            .then(result => setLastArchiveResult(result?.status ?? 'none'))
        }
      >
        archive worktree task
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench
            .archiveRuntimeTask(
              {
                deviceId: 'device-1',
                workspacePath: '/workspace/worktrees/9/project-alpha',
                taskId: 'runtime-worktree',
              },
              { force: true }
            )
            .then(result => setLastArchiveResult(result?.status ?? 'none'))
        }
      >
        force archive worktree task
      </button>
    </div>
  )
}

function ArchiveProjectConversationsProbe() {
  const workbench = useWorkbench()
  const [lastArchiveResult, setLastArchiveResult] = useState('')
  return (
    <div>
      <span data-testid="workbench-error">{workbench.state.error ?? ''}</span>
      <span data-testid="archive-result">{lastArchiveResult}</span>
      <button
        type="button"
        onClick={() =>
          void workbench
            .archiveProjectsConversations(['project:7', 'remote-project-key'])
            .then(result => setLastArchiveResult(result?.status ?? 'none'))
        }
      >
        archive project conversations
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench
            .archiveProjectsConversations(['project:7', 'remote-project-key'], { force: true })
            .then(result => setLastArchiveResult(result?.status ?? 'none'))
        }
      >
        force archive project conversations
      </button>
    </div>
  )
}

function ArchiveRemoteRuntimeTaskProbe() {
  const workbench = useWorkbench()
  const taskTitles =
    workbench.state.runtimeWork?.projects.flatMap(project =>
      project.deviceWorkspaces.flatMap(workspace => workspace.tasks.map(task => task.title))
    ) ?? []
  return (
    <div>
      <span data-testid="archive-remote-task-titles">{taskTitles.join('|')}</span>
      <button
        type="button"
        onClick={() =>
          void workbench.archiveRuntimeTask({
            deviceId: 'remote-device',
            workspacePath: '/srv/Wegent',
            taskId: 'remote-task',
          })
        }
      >
        archive remote task
      </button>
      <button type="button" onClick={() => void workbench.refreshWorkLists()}>
        refresh work lists
      </button>
    </div>
  )
}

function RuntimeOpenProbe({ runtime }: { runtime?: RuntimeTaskAddress['runtime'] } = {}) {
  const { workbench, paneSession, currentRuntimeTask } = useWorkbenchProbeSession()
  const taskLifecycle = useRuntimeTaskLifecycle(currentRuntimeTask)
  const [fileChangesDiff, setFileChangesDiff] = useState('')
  const [fileChangesStatus, setFileChangesStatus] = useState('')
  const fileChangesMessage = paneSession.messages.find(message => message.fileChanges)
  const fileChangesSubtaskId = fileChangesMessage?.subtaskId
  const fileChangesSummary = fileChangesMessage?.fileChanges
  return (
    <div>
      <span data-testid="current-runtime-task-address">
        {currentRuntimeTask
          ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
          : 'none'}
      </span>
      <span data-testid="runtime-open-messages">
        {paneSession.messages.map(message => message.content).join('|')}
      </span>
      <span data-testid="runtime-open-message-ids">
        {paneSession.messages.map(message => message.id).join('|')}
      </span>
      <span data-testid="runtime-open-message-created-at">
        {paneSession.messages.map(message => message.createdAt).join('|')}
      </span>
      <span data-testid="runtime-open-goal-flags">
        {paneSession.messages
          .filter(message => message.runtimeGoalRequest === true)
          .map(message => `goal:${message.content}`)
          .join('|') || 'none'}
      </span>
      <span data-testid="runtime-message-statuses">
        {paneSession.messages.map(message => `${message.role}:${message.status}`).join('|')}
      </span>
      <span data-testid="runtime-content-truncation">
        {paneSession.messages
          .map(
            message => `${message.id}:${message.contentTruncated === true ? 'truncated' : 'full'}`
          )
          .join('|')}
      </span>
      <span data-testid="runtime-transcript-loading">
        {paneSession.transcriptLoading ? 'loading' : 'idle'}
      </span>
      <span data-testid="runtime-transcript-loading-more">
        {paneSession.transcriptLoadingMoreBefore ? 'loading' : 'idle'}
      </span>
      <span data-testid="runtime-transcript-has-more">
        {paneSession.transcriptHasMoreBefore ? 'more' : 'done'}
      </span>
      <span data-testid="runtime-open-blocks">
        {paneSession.messages
          .flatMap(message => message.blocks ?? [])
          .map(block => {
            if (block.type === 'tool') return `tool:${block.toolName}:${block.status}`
            if (block.type === 'thinking') return `thinking:${block.content}:${block.status}`
            return `text:${block.content}:${block.status}`
          })
          .join('|')}
      </span>
      <span data-testid="runtime-open-block-times">
        {paneSession.messages
          .flatMap(message => message.blocks ?? [])
          .map(block => block.createdAt)
          .join('|')}
      </span>
      <span data-testid="runtime-open-file-changes">
        {paneSession.messages
          .map(message => {
            if (!message.fileChanges) return ''
            const paths = message.fileChanges.files.map(file => file.path).join(',')
            const counts = `${message.fileChanges.file_count}:${message.fileChanges.additions}:${message.fileChanges.deletions}`
            return [paths, counts].filter(Boolean).join(':')
          })
          .join('|')}
      </span>
      <span data-testid="runtime-open-error">{workbench.state.error ?? ''}</span>
      <span data-testid="runtime-goal-objective">{paneSession.goal?.objective ?? 'none'}</span>
      <span data-testid="runtime-goal-status">{paneSession.goal?.status ?? 'none'}</span>
      <span data-testid="current-runtime-task-running">
        {taskLifecycle?.derived.isRunning ? 'running' : 'idle'}
      </span>
      <span data-testid="runtime-file-changes-diff">{fileChangesDiff}</span>
      <span data-testid="runtime-file-changes-status">{fileChangesStatus}</span>
      <button
        type="button"
        onClick={() => {
          if (fileChangesSubtaskId) {
            void workbench
              .loadTurnFileChangesDiff(
                fileChangesSubtaskId,
                paneSession.messages,
                undefined,
                currentRuntimeTask
              )
              .then(setFileChangesDiff)
          }
        }}
      >
        review runtime file changes
      </button>
      <button
        type="button"
        onClick={() => {
          if (fileChangesSubtaskId && fileChangesSummary) {
            void workbench
              .loadTurnFileChangesDiff(
                fileChangesSubtaskId,
                [],
                fileChangesSummary,
                currentRuntimeTask
              )
              .then(setFileChangesDiff)
          }
        }}
      >
        review runtime file changes from stale messages
      </button>
      <button
        type="button"
        onClick={() => {
          if (fileChangesSubtaskId) {
            void workbench
              .revertTurnFileChanges(
                fileChangesSubtaskId,
                paneSession.messages,
                undefined,
                currentRuntimeTask
              )
              .then(fileChanges => setFileChangesStatus(fileChanges.status))
          }
        }}
      >
        revert runtime file changes
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
            ...(runtime ? { runtime } : {}),
          })
        }
      >
        open runtime a
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-b',
          })
        }
      >
        open runtime b
      </button>
      <button type="button" onClick={() => void paneSession.pauseCurrentResponse()}>
        stop current response
      </button>
      <button type="button" onClick={() => void paneSession.resumeCurrentGoal()}>
        resume runtime goal
      </button>
      <button type="button" onClick={paneSession.editCurrentGoal}>
        edit runtime goal
      </button>
      <button type="button" onClick={() => paneSession.setInput('更新后的目标')}>
        set edited runtime goal
      </button>
      <button type="button" onClick={() => void paneSession.send()}>
        send runtime goal
      </button>
      <MessageList
        messages={paneSession.messages}
        isWaitingForAssistant={paneSession.status.isWaitingForAssistantIndicator}
      />
      <button type="button" onClick={() => void paneSession.loadMoreTranscriptBefore()}>
        load older
      </button>
    </div>
  )
}

const BackgroundTaskModeProbe = memo(function BackgroundTaskModeProbe() {
  const workbench = useWorkbench()
  const address = {
    deviceId: 'device-1',
    workspacePath: '/workspace/project-alpha',
    taskId: 'runtime-a',
  }
  const selection = workbench.projectChat.resolveRuntimeTaskModelSelection(address)

  return (
    <div>
      <span data-testid="background-task-selected-mode">
        {selection.selectedModelOptions.collaborationMode ?? 'default'}
      </span>
      <button
        type="button"
        data-testid="set-background-task-mode"
        onClick={() =>
          workbench.projectChat.setRuntimeTaskSelectedModelOption(
            address,
            'collaborationMode',
            'read-only'
          )
        }
      >
        set background task mode
      </button>
    </div>
  )
})

function RuntimeGoalStatusProbe({ address }: { address: RuntimeTaskAddress }) {
  const lifecycle = useRuntimeTaskLifecycle(address)
  return <span data-testid="runtime-lifecycle-goal-status">{lifecycle?.goalStatus ?? 'none'}</span>
}

function RuntimeModelSelectionProbe() {
  const workbench = useWorkbench()
  const mimoModel = workbench.projectChat.models.find(model => model.name === 'local-model:mimo')
  const gptModel = workbench.projectChat.models.find(model => model.name === 'gpt-5.5')
  const backgroundTaskModel = workbench.projectChat.resolveRuntimeTaskModelSelection({
    deviceId: 'device-1',
    workspacePath: '/workspace/project-alpha',
    taskId: 'runtime-a',
  })

  return (
    <div>
      <span data-testid="selected-model">{workbench.projectChat.selectedModel?.name ?? ''}</span>
      <span data-testid="active-model">{workbench.projectChat.activeModel?.name ?? ''}</span>
      <span data-testid="runtime-model-task">
        {workbench.state.currentRuntimeTask?.taskId ?? ''}
      </span>
      <span data-testid="runtime-model-draft">
        {
          <ScopedDraftText
            store={workbench.projectChat.draftStore}
            scope={workbench.projectChat.scopeKey}
          />
        }
      </span>
      <span data-testid="background-task-selected-model">
        {backgroundTaskModel.selectedModel?.name ?? ''}
      </span>
      <span data-testid="background-task-active-model">
        {backgroundTaskModel.activeModel?.name ?? ''}
      </span>
      <span data-testid="background-task-selected-mode">
        {backgroundTaskModel.selectedModelOptions.collaborationMode ?? 'default'}
      </span>
      <button
        type="button"
        data-testid="set-background-task-mode"
        onClick={() =>
          workbench.projectChat.setRuntimeTaskSelectedModelOption(
            {
              deviceId: 'device-1',
              workspacePath: '/workspace/project-alpha',
              taskId: 'runtime-a',
            },
            'collaborationMode',
            'read-only'
          )
        }
      >
        set background task mode
      </button>
      <span data-testid="selected-mode">
        {workbench.projectChat.selectedModelOptions.collaborationMode ?? 'default'}
      </span>
      <span data-testid="selected-reasoning">
        {workbench.projectChat.selectedModelOptions.reasoning ?? ''}
      </span>
      <button
        type="button"
        onClick={() => {
          if (mimoModel) workbench.projectChat.setSelectedModel(mimoModel)
        }}
      >
        select mimo
      </button>
      <button
        type="button"
        data-testid="select-gpt-model"
        onClick={() => {
          if (gptModel) workbench.projectChat.setSelectedModel(gptModel)
        }}
      >
        select gpt
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          })
        }
      >
        open runtime a
      </button>
      <button type="button" onClick={() => workbench.projectChat.setInput('继续排查失败原因')}>
        set runtime draft
      </button>
      <button
        type="button"
        onClick={() => {
          if (mimoModel && workbench.state.currentRuntimeTask) {
            workbench.projectChat.setRuntimeTaskSelectedModelAndOptions(
              workbench.state.currentRuntimeTask,
              mimoModel,
              { reasoning: 'high' }
            )
          }
        }}
      >
        switch to mimo with options
      </button>
    </div>
  )
}

function FollowUpProbe() {
  const { workbench, paneSession, currentRuntimeTask } = useWorkbenchProbeSession()
  const imageAttachment = createImageAttachment()
  const localImageAttachment = createLocalImageAttachment()
  const firstQueuedMessage = paneSession.queuedMessages[0]
  const busyResumeQueuedMessagesWithInputRef = useRef(paneSession.resumeQueuedMessagesWithInput)
  const idleSendRef = useRef(paneSession.send)
  const gptModel =
    workbench.projectChat.models.find(model => model.name === 'gpt-5-2025-08-07') ?? null

  return (
    <div>
      <span data-testid="composer-input">
        {<ScopedDraftText store={paneSession.draftStore} scope={paneSession.scopeKey} />}
      </span>
      <span data-testid="pane-session-error">{paneSession.error ?? ''}</span>
      <span data-testid="queued-messages">
        {paneSession.queuedMessages
          .map(message => `${message.status}:${message.content}`)
          .join('|')}
      </span>
      <span data-testid="queued-message-ids">
        {paneSession.queuedMessages.map(message => message.id).join('|')}
      </span>
      <span data-testid="queued-message-created-at">
        {paneSession.queuedMessages.map(message => message.createdAt).join('|')}
      </span>
      <span data-testid="queued-runtime-state">
        {paneSession.queuedMessages
          .map(message =>
            message.runtimeQueued ? `runtime:${message.runtimeQueuePosition ?? ''}` : 'local'
          )
          .join('|')}
      </span>
      <span data-testid="queued-errors">
        {paneSession.queuedMessages.map(message => message.error ?? '').join('|')}
      </span>
      <span data-testid="queued-messages-paused">
        {paneSession.queuedMessagesPaused ? 'paused' : 'running'}
      </span>
      <span data-testid="queued-notices">
        {paneSession.queuedMessages.map(message => message.notice ?? '').join('|')}
      </span>
      <span data-testid="queued-guidance-acceptance">
        {paneSession.queuedMessages
          .map(message => (message.awaitingGuidanceAcceptance ? 'pending' : 'accepted'))
          .join('|')}
      </span>
      <span data-testid="runtime-attachment-count">{workbench.projectChat.attachments.length}</span>
      <span data-testid="code-comment-context-count">{paneSession.codeCommentContexts.length}</span>
      <span data-testid="browser-annotation-command">
        {paneSession.browserAnnotationCommand
          ? `${paneSession.browserAnnotationCommand.sequence}:${paneSession.browserAnnotationCommand.reason}`
          : 'none'}
      </span>
      <span data-testid="follow-up-current-runtime-task">
        {currentRuntimeTask
          ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
          : 'none'}
      </span>
      <span data-testid="follow-up-models">
        {workbench.projectChat.models.map(model => model.name).join('|')}
      </span>
      <span data-testid="follow-up-model-statuses">
        {workbench.projectChat.models
          .map(model => `${model.name}:${model.compatibilityDisabledReason ?? 'enabled'}`)
          .join('|')}
      </span>
      <span data-testid="follow-up-selected-model">
        {workbench.projectChat.selectedModel?.name ?? ''}
      </span>
      <span data-testid="follow-up-collaboration-mode">
        {workbench.projectChat.selectedModelOptions.collaborationMode ?? 'default'}
      </span>
      <span data-testid="guidance-messages">
        {paneSession.guidanceMessages
          .map(message => `${message.status}:${message.content}`)
          .join('|')}
      </span>
      <span data-testid="follow-up-messages">
        {paneSession.messages.map(message => `${message.role}:${message.content}`).join('|')}
      </span>
      <span data-testid="follow-up-pane-busy">{paneSession.status.isBusy ? 'busy' : 'idle'}</span>
      <button type="button" onClick={() => paneSession.setInput('继续修')}>
        set follow-up
      </button>
      <button type="button" onClick={() => paneSession.setInput('执行ls')}>
        set ls follow-up
      </button>
      <button
        data-testid="follow-up-add-code-comment"
        type="button"
        onClick={() =>
          paneSession.addCodeComment({
            id: 'comment-1',
            filePath: '/workspace/project-alpha/src/main.ts',
            fileName: 'main.ts',
            startLine: 1,
            endLine: 1,
            selectedText: 'const value = 1',
            comment: 'keep this context',
            createdAt: '2026-07-19T00:00:00.000Z',
          })
        }
      >
        add code comment
      </button>
      <button
        data-testid="follow-up-add-browser-annotation"
        type="button"
        onClick={() =>
          paneSession.addCodeComment({
            id: 'browser-annotation-1',
            source: 'browser_annotation',
            filePath: 'browser:https://example.com/page',
            fileName: 'Example page',
            startLine: 1,
            endLine: 1,
            selectedText: 'Submit button',
            comment: 'Use a clearer label',
            createdAt: '2026-08-13T00:00:00.000Z',
          })
        }
      >
        add browser annotation
      </button>
      <button type="button" onClick={paneSession.clearCodeComments}>
        clear code comments
      </button>
      <button type="button" onClick={() => void paneSession.setCurrentGoal()}>
        set follow-up goal
      </button>
      <button
        type="button"
        onClick={() => {
          if (gptModel) workbench.projectChat.setSelectedModel(gptModel)
        }}
      >
        select gpt model
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.setSelectedModelOption('collaborationMode', 'plan')}
      >
        enable follow-up plan mode
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.setSelectedModelOption('collaborationMode', 'default')}
      >
        disable follow-up plan mode
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.addExistingAttachment(imageAttachment)}
      >
        add image attachment
      </button>
      <button
        type="button"
        onClick={() => workbench.projectChat.addExistingAttachment(localImageAttachment)}
      >
        add local image attachment
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          })
        }
      >
        open follow-up runtime a
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-b',
          })
        }
      >
        open follow-up runtime b
      </button>
      <button
        type="button"
        onClick={() =>
          void workbench.archiveRuntimeTask({
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          })
        }
      >
        archive follow-up runtime a
      </button>
      <button type="button" onClick={() => workbench.selectProject(null)}>
        return standalone follow-up
      </button>
      <button type="button" onClick={() => workbench.startNewChat()}>
        sidebar new follow-up chat
      </button>
      <button type="button" onClick={() => void paneSession.send()}>
        send follow-up
      </button>
      <button
        data-testid="capture-idle-follow-up-send"
        type="button"
        onClick={() => {
          idleSendRef.current = paneSession.send
        }}
      >
        capture idle follow-up send
      </button>
      <button
        type="button"
        data-testid="capture-busy-follow-up-resume"
        onClick={() => {
          busyResumeQueuedMessagesWithInputRef.current = paneSession.resumeQueuedMessagesWithInput
        }}
      >
        capture busy follow-up resume
      </button>
      <button
        type="button"
        onClick={() => void busyResumeQueuedMessagesWithInputRef.current('手动消息')}
      >
        resume queue with manual input
      </button>
      <button
        type="button"
        onClick={() => void idleSendRef.current(undefined, { guideWhenBusy: true })}
      >
        send follow-up as guidance
      </button>
      <button
        data-testid="follow-up-interrupt-and-send"
        type="button"
        onClick={() => void paneSession.send(undefined, { interruptWhenBusy: true })}
      >
        interrupt and send follow-up
      </button>
      <button
        type="button"
        onClick={() =>
          void paneSession.sendRequestUserInputResponse(
            {
              answers: {
                implement: { answers: ['是的，执行此计划'] },
              },
            },
            { appendUserMessage: true, forceDefaultCollaborationMode: true }
          )
        }
      >
        submit implementation confirmation
      </button>
      <button type="button" onClick={() => void workbench.refreshWorkLists()}>
        refresh work lists
      </button>
      <button
        type="button"
        onClick={() => {
          if (firstQueuedMessage) paneSession.editQueuedMessage(firstQueuedMessage.id)
        }}
      >
        edit first queued
      </button>
      <button
        type="button"
        onClick={() => {
          if (firstQueuedMessage) void paneSession.sendQueuedAsGuidance(firstQueuedMessage.id)
        }}
      >
        guide first queued
      </button>
      <button
        data-testid="queued-interrupt-and-send-first"
        type="button"
        onClick={() => {
          if (firstQueuedMessage) void paneSession.interruptAndSendQueued(firstQueuedMessage.id)
        }}
      >
        interrupt first queued
      </button>
      <button
        data-testid="queued-force-start-first"
        type="button"
        onClick={() => {
          if (firstQueuedMessage) void paneSession.forceStartQueuedMessage(firstQueuedMessage.id)
        }}
      >
        force start first queued
      </button>
      <button
        data-testid="queued-cancel-first"
        type="button"
        onClick={() => {
          if (firstQueuedMessage) void paneSession.cancelQueuedMessage(firstQueuedMessage.id)
        }}
      >
        cancel first queued
      </button>
    </div>
  )
}

function ExternalRuntimeSendProbe() {
  const workbench = useWorkbench()

  return (
    <button
      type="button"
      onClick={() => {
        const optimisticUserMessage = createRuntimeUserMessage('修复 PR #2631')
        void workbench.sendRuntimePaneMessage(
          {
            address: {
              deviceId: 'device-1',
              workspacePath: '/workspace/project-alpha',
              taskId: 'runtime-a',
            },
            message: optimisticUserMessage.content,
          },
          { optimisticUserMessage }
        )
      }}
    >
      repair pull request
    </button>
  )
}

function ExecutionQueueCancelProbe({ address }: { address: RuntimeTaskAddress }) {
  const workbench = useWorkbench()
  const [result, setResult] = useState('idle')

  return (
    <>
      <span data-testid="execution-queue-cancel-result">{result}</span>
      <button
        data-testid="execution-queue-cancel"
        type="button"
        onClick={() => {
          setResult('pending')
          void workbench.cancelRuntimeTask(address).then(
            () => setResult('completed'),
            () => setResult('failed')
          )
        }}
      >
        stop execution queue task
      </button>
    </>
  )
}

function RuntimeTaskSkillsProbe() {
  const workbench = useWorkbench()
  const [appsResult, setAppsResult] = useState('idle')
  return (
    <div>
      <span data-testid="composer-apps-result">{appsResult}</span>
      <button
        type="button"
        onClick={() =>
          void workbench.openRuntimeTask({
            deviceId: 'runtime-device',
            workspacePath: '/workspace/runtime-device',
            taskId: 'runtime-skill-task',
          })
        }
      >
        open runtime skill task
      </button>
      <button type="button" onClick={() => void workbench.projectChat.listLocalSkills()}>
        list local skills
      </button>
      <button
        type="button"
        onClick={() => {
          setAppsResult('loading')
          void workbench.projectChat.listLocalApps().then(
            apps => setAppsResult(`loaded:${apps.map(app => app.id).join(',')}`),
            error => setAppsResult(`failed:${String(error)}`)
          )
        }}
      >
        list local apps
      </button>
    </div>
  )
}

function ComposerDirectorySendProbe({ message }: { message: string }) {
  const workbench = useWorkbench()
  const [result, setResult] = useState('idle')
  return (
    <>
      <RuntimeTaskSkillsProbe />
      <span data-testid="composer-directory-send-result">{result}</span>
      <button
        type="button"
        onClick={() => {
          setResult('sending')
          void workbench
            .sendRuntimePaneMessage({
              address: {
                deviceId: 'device-1',
                workspacePath: '/workspace/project-alpha',
                taskId: 'runtime-a',
              },
              message,
            })
            .then(sent => setResult(sent ? 'sent' : 'failed'))
        }}
      >
        send while reading composer directory
      </button>
    </>
  )
}

function StartSkillChatProbe() {
  const workbench = useWorkbench()
  const [result, setResult] = useState('not-started')

  return (
    <div>
      <span data-testid="available-skill-names">
        {workbench.projectChat.skills.map(skill => skill.name).join('|')}
      </span>
      <span data-testid="selected-skill-refs">
        {workbench.projectChat.selectedSkills
          .map(skill => `${skill.namespace}:${skill.name}:${String(skill.is_public)}`)
          .join('|')}
      </span>
      <span data-testid="skill-chat-key">{workbench.state.standaloneChatKey}</span>
      <span data-testid="skill-chat-start-result">{result}</span>
      <span data-testid="skill-chat-input">
        {
          <ScopedDraftText
            store={workbench.projectChat.draftStore}
            scope={workbench.projectChat.scopeKey}
          />
        }
      </span>
      <button
        type="button"
        onClick={() =>
          void Promise.resolve(workbench.startNewSkillChat(['sites:sites-building'])).then(
            started => setResult(started ? 'started' : 'missing')
          )
        }
      >
        start sites chat
      </button>
      <button
        type="button"
        onClick={() =>
          void Promise.resolve(
            workbench.startNewSkillChat(['sites:sites-building'], { allowLocalSkills: false })
          ).then(started => setResult(started ? 'started' : 'missing'))
        }
      >
        start backend sites chat
      </button>
    </div>
  )
}

describe('WorkbenchProvider runtime tasks', () => {
  test('publishes reminder items without invalidating workbench and sidebar consumers', async () => {
    const workbenchRender = vi.fn()
    const sidebarRender = vi.fn()
    const WorkbenchReader = memo(function WorkbenchReader() {
      workbenchRender(useWorkbench())
      return null
    })
    const SidebarReader = memo(function SidebarReader() {
      sidebarRender(useWorkbenchSidebarReminders())
      return null
    })
    function ReminderReader() {
      const ids = useWorkbenchTaskReminders().items.map(item => item.address.taskId)
      return <span data-testid="reminder-ids">{ids.join(',')}</span>
    }
    const { lifecycleStore } = renderWorkbenchWithLifecycleCoordinator(
      <>
        <BootstrapProbe />
        <WorkbenchReader />
        <SidebarReader />
        <ReminderReader />
      </>
    )
    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    const workbenchCount = workbenchRender.mock.calls.length
    const sidebarCount = sidebarRender.mock.calls.length
    const address = { deviceId: 'device-1', taskId: 'hidden-question' }
    act(() => {
      lifecycleStore.syncRuntimeTask(address, {
        taskId: address.taskId,
        title: 'Hidden question',
        workspacePath: '/workspace/repo',
        runtime: 'codex',
        interactionStatus: 'awaitingUserReply',
      })
    })
    expect(screen.getByTestId('reminder-ids')).toHaveTextContent(address.taskId)
    expect(workbenchRender).toHaveBeenCalledTimes(workbenchCount)
    expect(sidebarRender).toHaveBeenCalledTimes(sidebarCount)
  })

  test('coalesces work-change events while a list refresh is pending', async () => {
    let onChanged: ChatStreamHandlers['onRuntimeWorkChanged']
    const pending = deferred<RuntimeWorkListResponse>()
    const listRuntimeWork = vi
      .fn()
      .mockResolvedValueOnce(createRuntimeWork())
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(createRuntimeWork())
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
      chatStream: {
        subscribe: (handlers: ChatStreamHandlers) => {
          if (handlers.onRuntimeWorkChanged) onChanged = handlers.onRuntimeWorkChanged
          return vi.fn()
        },
      } as WorkbenchServices['chatStream'],
    })
    renderWorkbench(<ProjectSendProbe />, services)
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledOnce())
    act(() => {
      for (let index = 0; index < 20; index++) {
        onChanged?.({ taskId: `task-${index}`, deviceId: 'device-1' })
      }
    })
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(2))
    await act(async () => pending.resolve(createRuntimeWork()))
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(3))
  })

  test('clears archive ownership after a confirmed restoration from any tool', async () => {
    const address = { deviceId: 'device-1', taskId: 'restored-task' }
    const other = { deviceId: 'device-2', taskId: 'restored-task' }
    archiveRuntimeConversation(address)
    archiveRuntimeConversation(other)
    let onChanged: ChatStreamHandlers['onRuntimeWorkChanged']
    const services = createWorkbenchServices({
      chatStream: {
        subscribe: (handlers: ChatStreamHandlers) => {
          if (handlers.onRuntimeWorkChanged) onChanged = handlers.onRuntimeWorkChanged
          return vi.fn()
        },
      } as WorkbenchServices['chatStream'],
    })
    renderWorkbench(<ProjectSendProbe />, services)
    await waitFor(() => expect(onChanged).toBeDefined())
    act(() => onChanged?.({ ...address }))
    expect(isRuntimeConversationArchived(address)).toBe(true)
    act(() => onChanged?.({ taskId: address.taskId, archived: false }))
    expect(isRuntimeConversationArchived(address)).toBe(true)
    act(() => onChanged?.({ ...address, archived: false }))
    expect(isRuntimeConversationArchived(address)).toBe(false)
    expect(isRuntimeConversationArchived(other)).toBe(true)
    clearRuntimeConversationCacheForTests()
  })

  test('updates background archive cleanup errors outside the settings page', async () => {
    resetArchivedConversationsSettingsStateForTest()
    let onChanged: ChatStreamHandlers['onRuntimeWorkChanged']
    const services = createWorkbenchServices({
      chatStream: {
        subscribe: (handlers: ChatStreamHandlers) => {
          if (handlers.onRuntimeWorkChanged) onChanged = handlers.onRuntimeWorkChanged
          return vi.fn()
        },
      } as WorkbenchServices['chatStream'],
    })
    renderWorkbench(<ProjectSendProbe />, services)
    await waitFor(() => expect(onChanged).toBeDefined())
    act(() =>
      onChanged?.({
        taskId: 'task-1',
        deviceId: 'device-1',
        archiveCleanup: { workspacePath: '/managed/task-1/repo', errors: ['Git metadata missing'] },
      })
    )
    expect(getArchivedCleanupError()).toContain('Git metadata missing')
    act(() =>
      onChanged?.({
        taskId: 'task-2',
        deviceId: 'device-1',
        archiveCleanup: {
          workspacePath: '/managed/task-2/repo',
          errors: ['Worktree still in use'],
        },
      })
    )
    act(() =>
      onChanged?.({
        taskId: 'task-1',
        deviceId: 'device-1',
        archiveCleanup: { workspacePath: '/managed/task-1/repo', errors: [] },
      })
    )
    expect(getArchivedCleanupError()).not.toContain('Git metadata missing')
    expect(getArchivedCleanupError()).toContain('Worktree still in use')
    resetArchivedConversationsSettingsStateForTest()
  })

  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN')
    vi.useRealTimers()
    delete window.__WEWORK_RUNTIME_CONFIG__
    clearElectronRuntime()
    window.history.pushState({}, '', '/')
    localStorage.clear()
    clearLocalCodexPluginsReadStateCache()
    clearPluginMarketplaceCache()
    sessionStorage.clear()
    vi.clearAllMocks()
    resetLocalRuntimeChatStreamsForTests()
    resetComposerAppsMemory()
    resetRuntimeTerminalContextForTests()
    pluginApiMocks.cloudListInstalledPlugins.mockResolvedValue({ items: [] })
    localExecutorMocks.ensureLocalExecutorAvailable.mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'local-device',
      runtimeInstanceId: 'local-runtime',
    })
    localExecutorMocks.getLocalExecutorStatus.mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'local-device',
      runtimeInstanceId: 'local-runtime',
    })
    localExecutorMocks.ensureLocalExecutorStarted.mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'local-device',
      runtimeInstanceId: 'local-runtime',
    })
    localExecutorMocks.requestLocalExecutor.mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.list') {
        return { projects: [], chats: [], totalTasks: 0 }
      }
      return {}
    })
    localExecutorMocks.subscribeLocalExecutorEvents.mockResolvedValue(vi.fn())
  })

  test('passes the desktop layout preference to the cloud agent page with its login redirect', () => {
    render(
      <WorkspaceTabSurface
        active
        cloudWebUrl="https://example.com/login/oidc?access_token=test-token"
        lifecycleStore={new RuntimeTaskLifecycleStore('agent-tab')}
        services={createWorkbenchServices()}
        tab={{
          id: 'agent',
          kind: 'agent',
          title: 'Agent',
          contentRoute: '/app/wegent/resource-library?type=agent',
          fixed: true,
        }}
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
      />
    )
    const frame = screen.getByTestId('app-iframe-wegent')
    const url = new URL(frame.getAttribute('data-src')!)
    expect(url.pathname).toBe('/login/oidc')
    expect(url.searchParams.get('access_token')).toBe('test-token')
    expect(url.searchParams.get('redirect')).toBe('/resource-library?type=agent')
    expect(url.searchParams.get('wework_embed')).toBe('1')
    expect(frame).not.toHaveClass('app-view-surface')
  })

  test('keeps the task tab mounted and refreshes work only on a change event', async () => {
    let onChanged: ChatStreamHandlers['onRuntimeWorkChanged']
    const runtimeWorkApi = createRuntimeWorkApiMock()
    runtimeWorkApi.listRuntimeWork.mockResolvedValueOnce({ projects: [], chats: [], totalTasks: 0 })
    const services = createWorkbenchServices({
      runtimeWorkApi,
      chatStream: {
        subscribe: (handlers: ChatStreamHandlers) => {
          if (handlers.onRuntimeWorkChanged) onChanged = handlers.onRuntimeWorkChanged
          return vi.fn()
        },
      } as WorkbenchServices['chatStream'],
    })
    const cloudConnectionValue: CloudConnectionContextValue = {
      ...DISCONNECTED_STATE,
      isConnected: false,
      serviceKey: 'test-disconnected',
      connectWithAuthorization: vi.fn(),
      refreshUser: vi.fn(),
      disconnect: vi.fn(),
    }
    const lifecycleStore = new RuntimeTaskLifecycleStore('retained-task-tab')
    const tab = {
      id: 'fixed-task',
      kind: 'task' as const,
      title: 'Tasks',
      contentRoute: '/',
      fixed: true,
    }
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const renderTree = (active: boolean) => (
      <CloudConnectionContext.Provider value={cloudConnectionValue}>
        <WorkspaceTabSurface
          active={active}
          cloudWebUrl={null}
          lifecycleStore={lifecycleStore}
          nativeWorkbenchKind="task"
          services={services}
          tab={tab}
          user={user}
        />
      </CloudConnectionContext.Provider>
    )

    const module = 'plugins/wework-ui-core-apps.js'
    window.__WEWORK_DSH_UI_MODULES__ = {
      ...window.__WEWORK_DSH_UI_MODULES__,
      [module]: { default: BootstrapProbe },
    }
    await importDshUiModule(module)
    const { rerender } = render(renderTree(true))
    const workbench = screen.getByTestId('runtime-total')
    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(workbench).toHaveTextContent('0')
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledOnce()

    await act(async () => rerender(renderTree(false)))
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
    await act(async () => onChanged?.({ taskId: 'runtime-a', deviceId: 'device-1' }))
    await waitFor(() => expect(workbench).toHaveTextContent('3'))
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2)

    await act(async () => rerender(renderTree(true)))
    expect(screen.getByTestId('runtime-total')).toBe(workbench)
    expect(screen.getByRole('tabpanel')).toContainElement(workbench)
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2)
  })

  test('bootstraps with local app services in local-first runtime mode', async () => {
    setElectronRuntime()
    window.__WEWORK_RUNTIME_CONFIG__ = {
      desktopHost: 'electron',
      runtimeMode: 'local-first',
    }

    renderWorkbenchWithDefaultServices(<BootstrapProbe />)

    await waitFor(() => expect(screen.getByTestId('boot-state')).toHaveTextContent('local'))
    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'), {
      timeout: 3000,
    })
    expect(screen.getByTestId('project-count')).toHaveTextContent('0')
    expect(screen.getByTestId('runtime-total')).toHaveTextContent('0')
    expect(localExecutorMocks.ensureLocalExecutorAvailable).toHaveBeenCalledWith({ refresh: true })
    expect(localExecutorMocks.requestLocalExecutor).toHaveBeenCalledWith('runtime.tasks.list', {
      preferCached: true,
    })
  })

  test.each([null, 'Fork transcript unavailable'])(
    'opens a forked task before refreshing the runtime task list (setup error: %s)',
    async setupError => {
      const refreshRequest = deferred<RuntimeWorkListResponse>()
      const initialRuntimeWork = createRuntimeWork()
      initialRuntimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!.modelSelection = {
        modelName: 'wework-custom-desktop-e2e-responses',
        modelType: 'runtime',
        options: {
          codexProviderId: 'local-model:desktop-e2e-responses',
        },
      }
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi
          .fn()
          .mockResolvedValueOnce(initialRuntimeWork)
          .mockReturnValueOnce(refreshRequest.promise),
        forkRuntimeTask: vi.fn().mockResolvedValue({
          accepted: true,
          source: {
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-a',
          },
          target: {
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            taskId: 'runtime-fork',
          },
          runtime: 'codex',
          setupError,
          transcript: setupError
            ? null
            : {
                taskId: 'runtime-fork',
                workspacePath: '/workspace/project-alpha',
                runtime: 'codex',
                running: false,
                messages: [],
                turns: [
                  {
                    id: 'fork-turn',
                    status: 'completed',
                    runtimeStatus: 'done',
                    items: [
                      {
                        id: 'fork-assistant',
                        type: 'assistant_text',
                        content: 'Forked transcript is ready',
                      },
                    ],
                  },
                ],
              },
        }),
      })
      const services = createWorkbenchServices({
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      })

      const onForkSettled = vi.fn()
      renderWorkbench(<RuntimeTaskForkProbe onForkSettled={onForkSettled} />, services)

      await userEvent.click(await screen.findByTestId('open-fork-source'))
      await waitFor(() =>
        expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-a')
      )
      expect(screen.getByTestId('fork-current-project')).toHaveTextContent('7')

      await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))

      await waitFor(() =>
        expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-fork')
      )
      expect(screen.getByTestId('fork-current-project')).toHaveTextContent('7')
      expect(screen.getByTestId('fork-runtime-task-titles')).toHaveTextContent(
        'runtime-fork:Runtime A:optimistic'
      )
      expect(screen.getByTestId('fork-runtime-task-models')).toHaveTextContent(
        'runtime-fork:wework-custom-desktop-e2e-responses'
      )
      const forkMessages = getRuntimeConversationMessages({
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-fork',
      }).map(message => message.content)
      if (setupError) {
        expect(forkMessages).toEqual([])
        expect(screen.getByTestId('fork-setup-error')).toHaveTextContent(
          i18n.t('workbench.task_fork_setup_failed')
        )
      } else {
        expect(forkMessages).toContain('Forked transcript is ready')
        expect(screen.getByTestId('fork-setup-error')).toBeEmptyDOMElement()
      }
      expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2)

      refreshRequest.resolve(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-fork',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime fork',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          totalTasks: 1,
        })
      )
      await waitFor(() => expect(screen.getByTestId('fork-current-project')).toHaveTextContent('7'))
      await waitFor(() => expect(onForkSettled).toHaveBeenCalledWith(true))
      expect(runtimeWorkApi.forkRuntimeTask).toHaveBeenCalledTimes(1)
    }
  )

  test('requires confirmation before retrying an unconfirmed turn fork', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const source = {
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    }
    const target = { deviceId: source.deviceId, workspacePath: source.workspacePath }
    const request = {
      source,
      target,
      lastTurnId: 'completed-turn',
      modelSelection: { modelName: 'fork-model', modelType: 'runtime' },
    }
    const ambiguous = {
      accepted: false,
      code: 'fork_recovery_required',
      error: 'Native fork outcome is unknown',
      forkRecoveryToken: 'pending-attempt',
    }
    const retryResponse = deferred<typeof ambiguous>()
    const forkRuntimeTask = vi
      .fn()
      .mockResolvedValueOnce(ambiguous)
      .mockResolvedValueOnce(ambiguous)
      .mockReturnValueOnce(retryResponse.promise)
      .mockResolvedValueOnce({
        accepted: true,
        source,
        target: { ...target, taskId: 'runtime-fork' },
        runtime: 'codex',
      })
    const runtimeWork = createRuntimeWork()
    runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!.runtime = 'codex'
    const runtimeWorkApi = createRuntimeWorkApiMock({
      forkRuntimeTask,
      listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })
    const onForkSettled = vi.fn()
    renderWorkbench(<RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />, services)

    await userEvent.click(await screen.findByTestId('open-fork-source'))
    await waitFor(() =>
      expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-a')
    )

    await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))
    expect(await screen.findByTestId('fork-recovery-dialog')).toBeVisible()
    expect(forkRuntimeTask).toHaveBeenCalledTimes(1)
    expect(forkRuntimeTask).toHaveBeenLastCalledWith(expect.objectContaining(request))
    expect(forkRuntimeTask.mock.calls[0]![0].forkOperationId).toEqual(expect.any(String))
    await userEvent.click(screen.getByTestId('fork-recovery-cancel'))
    expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
    expect(forkRuntimeTask).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-a')

    await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))
    await userEvent.click(await screen.findByTestId('fork-recovery-confirm'))
    await waitFor(() => {
      expect(forkRuntimeTask).toHaveBeenCalledTimes(3)
      expect(forkRuntimeTask).toHaveBeenLastCalledWith({
        ...forkRuntimeTask.mock.calls[0]![0],
        forkRecoveryToken: 'pending-attempt',
      })
    })
    expect(screen.getByTestId('fork-recovery-confirm')).toBeDisabled()
    expect(screen.getByTestId('fork-recovery-cancel')).toBeDisabled()

    await act(async () => retryResponse.resolve({ ...ambiguous, forkRecoveryToken: 'new-attempt' }))
    expect(screen.getByTestId('fork-recovery-confirm')).toBeEnabled()
    expect(forkRuntimeTask).toHaveBeenCalledTimes(3)
    await userEvent.click(screen.getByTestId('fork-recovery-confirm'))
    await waitFor(() => {
      expect(forkRuntimeTask).toHaveBeenCalledTimes(4)
      expect(forkRuntimeTask).toHaveBeenLastCalledWith({
        ...forkRuntimeTask.mock.calls[0]![0],
        forkRecoveryToken: 'new-attempt',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-fork')
    )
    expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
    expect(onForkSettled).not.toHaveBeenCalled()
  })

  test.each([{ losesReply: false }, { losesReply: true }])(
    'reports closure for an unavailable fork after confirmation (lost reply: $losesReply)',
    async ({ losesReply }) => {
      vi.stubGlobal('crypto', webcrypto)
      const runtimeWork = createRuntimeWork()
      runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!.runtime = 'codex'
      const acknowledgement = deferred<{ accepted: boolean }>()
      let closed = false
      const forkRuntimeTask = vi.fn(async (operation: RuntimeTaskForkRequest) => {
        if (operation.forkReceiptAckAbandoned) return acknowledgement.promise
        if (operation.forkRecoveryAbandon) {
          closed = true
          if (losesReply) throw new Error('Close response was lost')
        }
        if (closed) {
          return {
            accepted: false,
            code: 'fork_recovery_abandoned',
            forkOperationId: operation.forkOperationId,
          }
        }
        return {
          accepted: false,
          code: 'fork_recovery_turn_unavailable',
          forkRecoveryToken: 'unavailable-reply',
          forkOperationId: operation.forkOperationId,
        }
      })
      const services = createWorkbenchServices({
        runtimeWorkApi: createRuntimeWorkApiMock({
          forkRuntimeTask,
          listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
        }),
      })
      const onForkSettled = vi.fn()
      renderWorkbench(<RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />, services)

      await userEvent.click(await screen.findByTestId('open-fork-source'))
      const action = screen.getByTestId('fork-current-runtime-task-action')
      await userEvent.click(action)
      await screen.findByTestId('fork-recovery-dialog')
      await userEvent.click(screen.getByTestId('fork-recovery-cancel'))
      expect(forkRuntimeTask).toHaveBeenCalledTimes(1)

      await userEvent.click(action)
      try {
        await userEvent.click(await screen.findByTestId('fork-recovery-confirm'))
        if (losesReply) {
          await waitFor(() => expect(onForkSettled).toHaveBeenCalledWith(false))
          expect(screen.queryByTestId('transient-notice')).not.toBeInTheDocument()
          await userEvent.click(action)
        }
        expect(await screen.findByTestId('transient-notice')).toHaveTextContent(
          i18n.t('workbench.task_fork_recovery_closed')
        )
      } finally {
        await act(async () => acknowledgement.resolve({ accepted: true }))
      }
      const [first, replay, close, ...terminalCalls] = forkRuntimeTask.mock.calls.map(
        ([request]) => request
      )
      expect(first!.forkOperationId).toEqual(expect.any(String))
      expect(replay).toEqual(first)
      expect(close).toEqual({
        ...first,
        forkRecoveryToken: 'unavailable-reply',
        forkRecoveryAbandon: true,
      })
      const expectedAcknowledgement = {
        forkOperationId: first!.forkOperationId,
        forkReceiptAckAbandoned: true,
      }
      if (losesReply) expect(terminalCalls[0]).toEqual(first)
      const acknowledgementRequest = terminalCalls.at(-1)
      expect(terminalCalls).toHaveLength(losesReply ? 2 : 1)
      expect(acknowledgementRequest).toMatchObject(expectedAcknowledgement)
      expect(acknowledgementRequest!.forkReceiptAckChildId).toBeUndefined()
      expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
      await waitFor(() =>
        expect(
          Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
        ).toEqual([])
      )
      expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-a')
      expect(onForkSettled).toHaveBeenCalledTimes(losesReply ? 1 : 0)
    }
  )

  test('keeps each concurrent fork recovery bound to the displayed reply across pane remounts', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const ambiguous = {
      accepted: false,
      code: 'fork_recovery_required',
      error: 'Native fork outcome is unknown',
      forkRecoveryToken: 'first-attempt',
    }
    const firstResponse = deferred<typeof ambiguous>()
    const secondResponse = deferred<typeof ambiguous>()
    const accepted = {
      accepted: true,
      source: {
        deviceId: 'device-1',
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
      },
      target: {
        deviceId: 'device-1',
        taskId: 'runtime-fork',
        workspacePath: '/workspace/project-alpha',
      },
      runtime: 'codex',
    }
    const retryResponse = deferred<typeof accepted>()
    const forkRuntimeTask = vi
      .fn()
      .mockReturnValueOnce(firstResponse.promise)
      .mockReturnValueOnce(secondResponse.promise)
      .mockReturnValueOnce(retryResponse.promise)
    const runtimeWork = createRuntimeWork()
    runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!.runtime = 'codex'
    const runtimeWorkApi = createRuntimeWorkApiMock({
      forkRuntimeTask,
      listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })
    const onForkSettled = vi.fn()
    function ForkPopoutProbe() {
      const { state } = useWorkbench()
      return (
        <SingleWorkbenchPane
          pane={{
            currentRuntimeTask: state.currentRuntimeTask,
            currentProject: state.currentProject,
          }}
          visible
          renderPane={() => <RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />}
        />
      )
    }
    renderWorkbench(<ForkPopoutProbe />, services)
    await userEvent.click(await screen.findByTestId('open-fork-source'))
    await waitFor(() =>
      expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-a')
    )

    try {
      await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))
      await waitFor(() => expect(forkRuntimeTask).toHaveBeenCalledTimes(1))
      await userEvent.click(screen.getByTestId('fork-second-turn-action'))
      await waitFor(() => expect(forkRuntimeTask).toHaveBeenCalledTimes(2))
      await act(async () => firstResponse.resolve(ambiguous))
      expect(await screen.findByTestId('fork-recovery-dialog')).toHaveTextContent(
        'First completed reply'
      )
      await act(async () =>
        secondResponse.resolve({ ...ambiguous, forkRecoveryToken: 'second-attempt' })
      )
      expect(screen.getByTestId('fork-recovery-dialog')).toHaveTextContent('First completed reply')
      expect(screen.getByTestId('fork-recovery-dialog')).not.toHaveTextContent(
        'Second completed reply'
      )

      await userEvent.click(screen.getByTestId('fork-recovery-confirm'))
      await waitFor(() => {
        expect(forkRuntimeTask).toHaveBeenCalledTimes(3)
        expect(forkRuntimeTask).toHaveBeenLastCalledWith({
          ...forkRuntimeTask.mock.calls[0]![0],
          forkRecoveryToken: 'first-attempt',
        })
      })
      const sourcePaneButton = screen.getByTestId('open-fork-source')
      await act(async () => retryResponse.resolve(accepted))
      await waitFor(() =>
        expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-fork')
      )
      expect(sourcePaneButton).not.toBeInTheDocument()
      expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
      await userEvent.click(screen.getByTestId('open-fork-source'))
      expect(await screen.findByTestId('fork-recovery-dialog')).toHaveTextContent(
        'Second completed reply'
      )
      await userEvent.click(screen.getByTestId('fork-recovery-cancel'))
      expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
      expect(forkRuntimeTask).toHaveBeenCalledTimes(3)
      expect(onForkSettled).not.toHaveBeenCalled()
    } finally {
      firstResponse.resolve(ambiguous)
      secondResponse.resolve(ambiguous)
      retryResponse.resolve(accepted)
    }
  })

  test('sends a remote App turn fork through HTTP without creating a replay receipt', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const appDevice = {
      id: 1,
      device_id: 'app-registration',
      device_type: 'app',
      execution_target_id: 'device-1',
      name: 'Remote App',
      status: 'online',
      runtime_features: { remoteTaskAccess: { enabled: true, version: 1 } },
    }
    const forkRequests: RuntimeTaskForkRequest[] = []
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/devices')) {
        return Response.json({ items: [appDevice] })
      }
      if (url.pathname.endsWith('/runtime-work/fork')) {
        forkRequests.push(JSON.parse(String(init?.body)))
        throw new Error('Fork response was lost')
      }
      throw new Error(`Unexpected request to ${url.pathname}`)
    })
    try {
      const hybrid = createHybridWorkbenchServices({
        apiBaseUrl: 'https://cloud.example.test/api',
        socketBaseUrl: 'https://cloud.example.test',
        socketPath: '/socket.io',
        token: 'test-token',
        user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
      })
      const runtimeWork = createRuntimeWork()
      const sourceTask = runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!
      sourceTask.runtime = 'codex'
      sourceTask.threadId = 'app-native-thread'
      const runtimeWorkApi = createRuntimeWorkApiMock({
        forkRuntimeTask: hybrid.runtimeWorkApi!.forkRuntimeTask,
        resolveRuntimeTaskForkTransport: hybrid.runtimeWorkApi!.resolveRuntimeTaskForkTransport,
        listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
      })
      const onForkSettled = vi.fn()
      renderWorkbench(
        <RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />,
        createWorkbenchServices({ runtimeWorkApi })
      )

      await userEvent.click(await screen.findByTestId('open-fork-source'))
      await waitFor(() =>
        expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent(sourceTask.taskId)
      )
      await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))
      await waitFor(() => expect(onForkSettled).toHaveBeenCalledWith(false))
      expect(forkRequests).toHaveLength(1)
      expect(forkRequests[0]).toMatchObject({
        source: { deviceId: 'device-1', taskId: sourceTask.taskId },
        target: { deviceId: 'device-1' },
        lastTurnId: 'completed-turn',
      })
      expect(forkRequests[0]).not.toHaveProperty('forkOperationId')
      expect(
        Object.keys(localStorage).some(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toBe(false)
    } finally {
      fetch.mockRestore()
    }
  })

  test('reuses a lost turn-fork response after remounting and retires only an observed child', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const runtimeWork = createRuntimeWork()
    const sourceTask = runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!
    sourceTask.runtime = 'codex'
    sourceTask.threadId = 'source-native-thread'
    let ackOpenedTask: string | null = null
    let failAck = true
    const forkRuntimeTask = vi
      .fn(async (request: RuntimeTaskForkRequest) => {
        if (request.forkReceiptAckChildId) {
          ackOpenedTask = screen.getByTestId('fork-current-runtime-task').textContent
          const accepted = !failAck
          failAck = false
          return { accepted, error: accepted ? undefined : 'Receipt cleanup failed' }
        }
        return {
          accepted: true,
          source: request.source,
          target: { ...request.target, taskId: 'runtime-fork' },
          runtime: 'codex',
          forkOperationId: request.forkOperationId,
        }
      })
      .mockRejectedValueOnce(new Error('Fork response was lost'))
    const runtimeWorkApi = createRuntimeWorkApiMock({
      forkRuntimeTask,
      listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })
    const onForkSettled = vi.fn()
    const openSource = async () => {
      await userEvent.click(await screen.findByTestId('open-fork-source'))
      await waitFor(() =>
        expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent(sourceTask.taskId)
      )
      await userEvent.click(screen.getByTestId('fork-current-runtime-task-action'))
    }
    const first = renderWorkbench(
      <RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />,
      services
    )
    await openSource()
    await waitFor(() => expect(onForkSettled).toHaveBeenCalledWith(false))
    const originalOperation = forkRuntimeTask.mock.calls[0]![0]
    expect(originalOperation.forkOperationId).toEqual(expect.any(String))
    first.unmount()

    sourceTask.taskId = 'runtime-rekeyed'
    navigateTo('/')
    renderWorkbench(
      <RuntimeTaskForkProbe
        onForkSettled={onForkSettled}
        turnFork
        sourceTaskId={sourceTask.taskId}
        forkModelName="changed-model"
      />,
      services
    )
    await waitFor(() =>
      expect(screen.getByTestId('fork-runtime-task-titles')).toHaveTextContent(sourceTask.taskId)
    )
    await openSource()
    await waitFor(() => expect(forkRuntimeTask).toHaveBeenCalledTimes(3))
    const recoveredOperation = {
      ...originalOperation,
      source: { ...originalOperation.source, taskId: sourceTask.taskId },
    }
    expect(forkRuntimeTask.mock.calls[1]![0]).toMatchObject(recoveredOperation)
    expect(forkRuntimeTask.mock.calls[2]![0]).toMatchObject({
      ...recoveredOperation,
      forkReceiptAckChildId: 'runtime-fork',
    })
    expect(ackOpenedTask).toBe('runtime-fork')
    expect(screen.getByTestId('fork-current-runtime-task')).toHaveTextContent('runtime-fork')
    expect(onForkSettled).toHaveBeenCalledTimes(1)

    await openSource()
    await waitFor(() => expect(forkRuntimeTask).toHaveBeenCalledTimes(6))
    expect(forkRuntimeTask.mock.calls[3]![0]).toMatchObject({
      ...recoveredOperation,
      forkReceiptAckChildId: 'runtime-fork',
    })
    const nextOperation = forkRuntimeTask.mock.calls[4]![0]
    expect(nextOperation).toMatchObject({
      ...recoveredOperation,
      forkOperationId: expect.any(String),
      modelSelection: { modelName: 'changed-model', modelType: 'runtime' },
    })
    expect(nextOperation.forkOperationId).not.toBe(originalOperation.forkOperationId)
    const ackSource = { ...nextOperation.source }
    delete ackSource.runtimeHandle
    expect(forkRuntimeTask.mock.calls[5]![0]).toMatchObject({
      ...nextOperation,
      source: ackSource,
      forkReceiptAckChildId: 'runtime-fork',
    })
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('rejects a concurrent turn fork instead of queuing a second child', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', runtime: 'codex' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const started = deferred<void>()
    const release = deferred<void>()
    const send = vi.fn(async (operation: RuntimeTaskForkRequest) => {
      if (!operation.forkReceiptAckChildId) {
        started.resolve()
        await release.promise
      }
      return {
        accepted: true,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
        forkOperationId: operation.forkOperationId,
      }
    })
    const consume = vi.fn(async () => {})
    const transport = keyedForkTransport(send)
    const first = runRuntimeTaskFork('fork-test', request, transport, consume)
    try {
      await started.promise
      await expect(
        runRuntimeTaskFork(
          'fork-test',
          { ...request, source: { ...request.source, threadId: 'native-thread' } },
          transport,
          consume
        )
      ).rejects.toThrow('This fork is already in progress')
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await first
    }
    expect(consume).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[1]![0].forkReceiptAckChildId).toBe('child')
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('replays the task-only fork intent after its native thread ID arrives', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', runtime: 'codex' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const send = vi
      .fn(async (operation: RuntimeTaskForkRequest) => ({
        accepted: true,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
        forkOperationId: operation.forkOperationId,
      }))
      .mockRejectedValueOnce(new Error('Fork response was lost'))
    const consume = vi.fn(async () => {})
    const transport = keyedForkTransport(send)
    await expect(
      runRuntimeTaskFork('fork-alias-test', request, transport, consume)
    ).rejects.toThrow('Fork response was lost')
    const original = send.mock.calls[0]![0]
    await runRuntimeTaskFork(
      'fork-alias-test',
      {
        ...request,
        source: {
          ...request.source,
          threadId: 'native-thread',
          runtimeHandle: { sessionId: 'native-thread' },
        },
      },
      transport,
      consume
    )
    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.calls[1]![0]).toEqual(original)
    expect(send.mock.calls[2]![0]).toMatchObject({ ...original, forkReceiptAckChildId: 'child' })
    expect(consume).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('replays a received fork even when its saved model cannot be prepared', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: {
        deviceId: 'device-1',
        taskId: 'source',
        threadId: 'native-source',
        runtime: 'codex',
      },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
      modelSelection: { modelName: 'gpt-5.6-sol', modelType: 'runtime' },
    }
    const changedModel: RuntimeTaskForkRequest = {
      ...request,
      modelSelection: { modelName: 'gpt-5.6', modelType: 'runtime' },
    }
    const prepareLocalModelCatalog = vi
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error('Model is unavailable'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Model is unavailable again'))
    let loseReply = true
    let waitForModel = true
    const requestExecutor = vi.fn().mockImplementation(async (method, operation) => {
      if (method === 'runtime.tasks.replay_fork_at_turn' && waitForModel) {
        waitForModel = false
        return {
          accepted: false,
          code: 'fork_model_required',
          forkOperationId: operation.forkOperationId,
        }
      }
      if (
        method === 'runtime.tasks.fork_at_turn_keyed' &&
        !operation.forkReceiptAckChildId &&
        loseReply
      ) {
        loseReply = false
        throw new Error('Fork response was lost')
      }
      return {
        accepted: true,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
        forkOperationId: operation.forkOperationId,
      }
    })
    const api = createRuntimeWorkApiFromIpc(requestExecutor, async () => 'device-1', {
      prepareLocalModelCatalog,
    })
    const transport = await api.resolveRuntimeTaskForkTransport()
    const consume = vi.fn(async () => {})
    const nativeForks = () =>
      requestExecutor.mock.calls.filter(
        ([method, operation]) =>
          turnForkDispatchMethods.includes(method) && !operation.forkReceiptAckChildId
      )
    await expect(
      runRuntimeTaskFork('fork-preparation-test', request, transport, consume)
    ).rejects.toThrow('Model is unavailable')
    expect(nativeForks()).toHaveLength(0)
    await expect(
      runRuntimeTaskFork('fork-preparation-test', changedModel, transport, consume)
    ).rejects.toThrow('Fork response was lost')
    expect(nativeForks()).toHaveLength(1)
    const [originalMethod, original] = nativeForks()[0]!
    expect(originalMethod).toBe('runtime.tasks.fork_at_turn_keyed')
    expect(original.modelSelection).toEqual(changedModel.modelSelection)
    await expect(
      runRuntimeTaskFork('fork-preparation-test', request, transport, consume)
    ).rejects.toThrow('Model is unavailable again')
    expect(nativeForks()).toHaveLength(1)
    await runRuntimeTaskFork('fork-preparation-test', request, transport, consume)
    expect(nativeForks()).toHaveLength(1)
    expect(prepareLocalModelCatalog).toHaveBeenCalledTimes(3)
    const replays = requestExecutor.mock.calls.filter(
      ([method, operation]) =>
        method === 'runtime.tasks.replay_fork_at_turn' && !operation.forkReceiptAckChildId
    )
    expect(replays).toEqual(
      Array.from({ length: 2 }, () => [
        'runtime.tasks.replay_fork_at_turn',
        expect.objectContaining({
          source: expect.objectContaining({ threadId: 'native-source' }),
          lastTurnId: request.lastTurnId,
          forkOperationId: original.forkOperationId,
          modelSelection: changedModel.modelSelection,
        }),
        'device-1',
      ])
    )
    expect(requestExecutor).toHaveBeenLastCalledWith(
      'runtime.tasks.replay_fork_at_turn',
      expect.objectContaining({
        forkOperationId: original.forkOperationId,
        forkReceiptAckChildId: 'child',
      }),
      'device-1'
    )
    expect(consume).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        forkOperationId: original.forkOperationId,
        modelSelection: changedModel.modelSelection,
      }),
      expect.objectContaining({ accepted: true })
    )
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('releases a saved fork whose model preparation failed after an absent receipt was proved', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: {
        deviceId: 'device-1',
        taskId: 'source',
        threadId: 'native-source',
        runtime: 'codex',
      },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
      modelSelection: { modelName: 'gpt-5.6-sol', modelType: 'runtime' },
    }
    const changed: RuntimeTaskForkRequest = {
      ...request,
      modelSelection: { modelName: 'gpt-5.6', modelType: 'runtime' },
    }
    const prepareLocalModelCatalog = vi
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Saved model was removed'))
    let loseRequest = true
    const requestExecutor = vi.fn().mockImplementation(async (method, operation) => {
      if (method === 'runtime.tasks.replay_fork_at_turn' && !operation.forkReceiptAckChildId) {
        return {
          accepted: false,
          code: 'fork_receipt_missing',
          forkOperationId: operation.forkOperationId,
        }
      }
      if (
        method === 'runtime.tasks.fork_at_turn_keyed' &&
        !operation.forkReceiptAckChildId &&
        loseRequest
      ) {
        loseRequest = false
        throw new Error('Fork request was lost')
      }
      return {
        accepted: true,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
        forkOperationId: operation.forkOperationId,
      }
    })
    const api = createRuntimeWorkApiFromIpc(requestExecutor, async () => 'device-1', {
      prepareLocalModelCatalog,
    })
    const transport = await api.resolveRuntimeTaskForkTransport()
    const consume = vi.fn(async (_operation, result) => {
      if (!result.accepted) throw new Error(result.error)
    })
    const forkCalls = () =>
      requestExecutor.mock.calls.filter(
        ([method]) =>
          turnForkDispatchMethods.includes(method) || method === 'runtime.tasks.replay_fork_at_turn'
      )

    await expect(
      runRuntimeTaskFork('fork-missing-receipt', request, transport, consume)
    ).rejects.toThrow('Fork request was lost')
    const original = forkCalls()[0]![1]
    await expect(
      runRuntimeTaskFork('fork-missing-receipt', changed, transport, consume)
    ).rejects.toThrow('Saved model was removed')
    expect(forkCalls()).toHaveLength(2)
    expect(requestExecutor).toHaveBeenLastCalledWith(
      'runtime.tasks.replay_fork_at_turn',
      expect.objectContaining({
        forkOperationId: original.forkOperationId,
        modelSelection: request.modelSelection,
      }),
      'device-1'
    )

    await runRuntimeTaskFork('fork-missing-receipt', changed, transport, consume)
    const [method, replacement] = forkCalls()[2]!
    expect(method).toBe('runtime.tasks.fork_at_turn_keyed')
    expect(replacement.modelSelection).toEqual(changed.modelSelection)
    expect(replacement.forkOperationId).not.toEqual(original.forkOperationId)
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('replays a lost fork under its original device alias after discovery canonicalizes it', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-alias', taskId: 'source', threadId: 'native-source' },
      target: { deviceId: 'device-alias', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const accepted = async (operation: RuntimeTaskForkRequest) => ({
      accepted: true,
      source: operation.source,
      target: { ...operation.target, taskId: 'child' },
      runtime: 'codex' as const,
      forkOperationId: operation.forkOperationId,
    })
    const send = vi.fn(accepted).mockRejectedValueOnce(new Error('Lost reply'))
    const replay = vi.fn(accepted)
    const transport = {
      forkRuntimeTask: send,
      replayRuntimeTaskFork: replay,
      supportsTurnReceipts: true,
    }
    const consume = vi.fn(async () => {})

    await expect(runRuntimeTaskFork('fork-alias', request, transport, consume)).rejects.toThrow(
      'Lost reply'
    )
    await runRuntimeTaskFork(
      'fork-alias',
      {
        ...request,
        source: { ...request.source, deviceId: 'device-canonical' },
        target: { ...request.target, deviceId: 'device-canonical' },
      },
      transport,
      consume,
      { aliases: ['device-canonical', 'device-alias'] }
    )
    const original = send.mock.calls[0]![0]
    expect(send).toHaveBeenCalledTimes(1)
    expect(replay).toHaveBeenCalledTimes(2)
    expect(replay).toHaveBeenNthCalledWith(1, original, false)
    expect(replay.mock.calls[1]![0]).toMatchObject({ ...original, forkReceiptAckChildId: 'child' })
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('serializes fork preparation across a device alias discovered during the first read', async () => {
    vi.stubGlobal('crypto', webcrypto)
    setElectronRuntime()
    const firstRead = deferred<void>()
    const releaseFirstRead = deferred<void>()
    const records = new Map<string, { raw: string; revision: string }>()
    const host = vi
      .spyOn(desktopHost, 'invokeDesktopHost')
      .mockImplementation(async (capability, params) => {
        const key = `${params?.acknowledgementOwner ?? 'pending'}:${params?.key}`
        if (capability === 'rendererStorage.readPendingForkOperation') {
          if (host.mock.calls.length === 1) {
            firstRead.resolve()
            await releaseFirstRead.promise
          }
          return records.get(key) ?? null
        }
        if (capability === 'rendererStorage.writePendingForkOperation') {
          expect(params?.expected).toBe(records.get(key)?.revision ?? null)
          if (typeof params?.raw === 'string')
            records.set(key, { raw: params.raw, revision: params.raw })
          else records.delete(key)
          return
        }
        throw new Error(`Unexpected host capability ${capability}`)
      })
    const operation: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-alias', taskId: 'source', threadId: 'native-source' },
      target: { deviceId: 'device-alias', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const canonical = {
      ...operation,
      source: { ...operation.source, deviceId: 'device-canonical' },
      target: { ...operation.target, deviceId: 'device-canonical' },
    }
    const routing = { aliases: ['device-canonical', 'device-alias'] }
    const accepted = async (request: RuntimeTaskForkRequest) => ({
      accepted: true,
      source: request.source,
      target: { ...request.target, taskId: 'child' },
      runtime: 'codex' as const,
      forkOperationId: request.forkOperationId,
    })
    const send = vi.fn(accepted).mockRejectedValue(new Error('Lost reply'))
    const replay = vi.fn(accepted)
    const transport = {
      forkRuntimeTask: send,
      replayRuntimeTaskFork: replay,
      supportsTurnReceipts: true,
    }
    const consume = vi.fn(async () => {})
    const original = runRuntimeTaskFork('fork-alias-race', operation, transport, consume).catch(
      (error: unknown) => error
    )
    try {
      await firstRead.promise
      await expect(
        runRuntimeTaskFork('fork-alias-race', canonical, transport, consume, routing)
      ).rejects.toThrow('This fork is already in progress')
      expect(send).not.toHaveBeenCalled()
      releaseFirstRead.resolve()
      expect(await original).toEqual(new Error('Lost reply'))
      await runRuntimeTaskFork('fork-alias-race', canonical, transport, consume, routing)
      expect(send).toHaveBeenCalledOnce()
      const submitted = send.mock.calls[0]![0]
      expect(replay).toHaveBeenNthCalledWith(1, submitted, false)
      expect(replay.mock.calls[1]![0]).toMatchObject({
        ...submitted,
        forkReceiptAckChildId: 'child',
      })
      await waitFor(() => expect(records.size).toBe(0))
    } finally {
      releaseFirstRead.resolve()
      await original
      host.mockRestore()
      clearElectronRuntime()
    }
  })

  test('closes an ambiguous fork without redispatch after an older executor upgrades before its first replay', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const runtimeWork = createRuntimeWork()
    runtimeWork.projects[0]!.deviceWorkspaces[0]!.tasks[0]!.runtime = 'codex'
    const keyed = 'runtime.tasks.fork_at_turn_keyed'
    const legacy = 'runtime.tasks.fork_at_turn'
    const replay = 'runtime.tasks.replay_fork_at_turn'
    let upgraded = false
    const requestExecutor = vi.fn().mockImplementation(async (method, operation) => {
      if (!upgraded && method === keyed)
        throw new desktopHost.DesktopHostError(
          'unsupported_method',
          `Unsupported runtime RPC method: ${keyed}`
        )
      if (!upgraded && method === legacy) throw new Error('Lost reply')
      if (upgraded && method === replay && !operation.forkReceiptAckChildId)
        return {
          accepted: false,
          code: 'fork_receipt_missing',
          forkOperationId: operation.forkOperationId,
        }
      if (upgraded && (method === keyed || method === replay))
        return {
          accepted: true,
          source: operation.source,
          target: { ...operation.target, taskId: 'runtime-fork' },
          runtime: 'codex',
          forkOperationId: operation.forkOperationId,
        }
      throw new Error(`Unexpected request to ${method}`)
    })
    const api = createRuntimeWorkApiFromIpc(requestExecutor, async () => 'device-1', {
      transportLabel: 'Cloud',
      user: { id: 1, user_name: 'alice', email: 'alice@example.test' },
    })
    let offline = false
    const resolveRuntimeTaskForkTransport = vi.fn(async () => {
      if (offline) throw new Error('Executor is offline')
      return api.resolveRuntimeTaskForkTransport()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
      resolveRuntimeTaskForkTransport,
    })
    const onForkSettled = vi.fn()
    renderWorkbench(
      <RuntimeTaskForkProbe onForkSettled={onForkSettled} turnFork />,
      createWorkbenchServices({ runtimeWorkApi })
    )

    await userEvent.click(await screen.findByTestId('open-fork-source'))
    const action = screen.getByTestId('fork-current-runtime-task-action')
    await userEvent.click(action)
    await waitFor(() => expect(onForkSettled).toHaveBeenCalledWith(false))
    expect(requestExecutor.mock.calls.map(([method]) => method)).toEqual([keyed, legacy])
    const original = requestExecutor.mock.calls[1]![1]
    expect(original.forkOperationId).toEqual(expect.any(String))

    // The transport now returns a valid missing receipt before it ever saw a replay.
    upgraded = true
    await userEvent.click(action)
    const dialog = await screen.findByTestId('fork-recovery-dialog')
    expect(dialog).toHaveTextContent(i18n.t('workbench.task_fork_recovery_legacy'))
    expect(dialog).toHaveTextContent(i18n.t('workbench.task_fork_recovery_description'))
    expect(requestExecutor.mock.calls.map(([method]) => method)).toEqual([keyed, legacy, replay])
    expect(requestExecutor.mock.calls[2]![1]).toEqual(
      expect.objectContaining({
        forkOperationId: original.forkOperationId,
        source: original.source,
        target: original.target,
        lastTurnId: original.lastTurnId,
        modelSelection: original.modelSelection,
      })
    )
    expect(requestExecutor.mock.calls[2]![1]).not.toHaveProperty('modelConfig')
    await userEvent.click(screen.getByTestId('fork-recovery-cancel'))
    expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
    expect(requestExecutor).toHaveBeenCalledTimes(3)

    await userEvent.click(action)
    await screen.findByTestId('fork-recovery-dialog')
    expect(requestExecutor).toHaveBeenCalledTimes(3)
    offline = true
    await userEvent.click(screen.getByTestId('fork-recovery-confirm'))
    expect(await screen.findByTestId('transient-notice')).toHaveTextContent(
      i18n.t('workbench.task_fork_recovery_closed')
    )
    expect(resolveRuntimeTaskForkTransport).toHaveBeenCalledTimes(3)
    expect(requestExecutor).toHaveBeenCalledTimes(3)
    expect(screen.queryByTestId('fork-recovery-dialog')).not.toBeInTheDocument()
    expect(
      Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
    ).toHaveLength(0)

    offline = false
    await userEvent.click(action)
    await waitFor(() => expect(requestExecutor).toHaveBeenCalledTimes(5))
    expect(requestExecutor.mock.calls[3]![0]).toBe(keyed)
    expect(requestExecutor.mock.calls[3]![1].forkOperationId).not.toBe(original.forkOperationId)
    expect(requestExecutor.mock.calls[4]).toEqual([
      replay,
      expect.objectContaining({
        forkOperationId: requestExecutor.mock.calls[3]![1].forkOperationId,
        forkReceiptAckChildId: 'runtime-fork',
      }),
      'device-1',
    ])
  })

  test('suspends saved fork acknowledgements when the last observer leaves a held tab', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const options = {
      pathname: '/',
      search: '',
      storageScope: 'fork-ack-held-tab',
      labels: { task: 'Task', board: 'Board', agent: 'Agent', auxiliary: '', auxiliaryRoutes: {} },
    }
    const tabs = createWorkspaceTabsSession(options)
    const releaseTabs = tabs.observe(options).subscribe(() => {})
    const tabId = tabs.getSessionSnapshot().state.activeTabId
    const tickets = new Map<string, string>()
    const drained = deferred<void>()
    const storage = [
      vi
        .spyOn(forkAckStorage, 'writeForkAckTicket')
        .mockImplementation(async (_owner, key, raw) => {
          tickets.set(key, raw)
          return true
        }),
      vi.spyOn(forkAckStorage, 'readForkAckTicket').mockImplementation(async (_owner, key) => {
        return tickets.get(key) ?? null
      }),
      vi.spyOn(forkAckStorage, 'removeForkAckTicket').mockImplementation(async (_owner, key) => {
        tickets.delete(key)
      }),
      vi.spyOn(forkAckStorage, 'listForkAckTickets').mockImplementation(async function* () {
        yield* tickets.keys()
        drained.resolve()
      }),
    ]
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', threadId: 'native-source' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const result = (operation: RuntimeTaskForkRequest, accepted: boolean) => ({
      accepted,
      source: operation.source,
      target: { ...operation.target, taskId: 'child' },
      runtime: 'codex' as const,
      forkOperationId: operation.forkOperationId,
    })
    const send = vi.fn(async (operation: RuntimeTaskForkRequest) => result(operation, true))
    const transport = keyedForkTransport(send)
    const resolving = deferred<void>()
    const resolveTransport = deferred<RuntimeTaskForkTransport>()
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        resolveRuntimeTaskForkTransport: vi.fn(() => {
          resolving.resolve()
          return resolveTransport.promise
        }),
      }),
    })
    let view: ReturnType<typeof render> | undefined
    try {
      await runRuntimeTaskFork(
        workbenchOwnershipKey(DISCONNECTED_STATE, user),
        request,
        keyedForkTransport(async operation => result(operation, !operation.forkReceiptAckChildId)),
        async () => {}
      )
      expect(tickets.size).toBe(1)
      view = render(
        <WorkspaceTabsSessionContext.Provider value={tabs}>
          <WorkbenchProvider services={services} user={user} workspaceTabId={tabId}>
            <BootstrapProbe />
          </WorkbenchProvider>
        </WorkspaceTabsSessionContext.Provider>
      )
      await act(async () => {
        await resolving.promise
      })
      view.unmount()
      await act(async () => {
        resolveTransport.resolve(transport)
        await drained.promise
      })
      expect(tabs.getSessionSnapshot()).toMatchObject({
        active: true,
        state: { activeTabId: tabId },
      })
      expect(send).not.toHaveBeenCalled()
      expect(tickets.size).toBe(1)
    } finally {
      view?.unmount()
      resolveTransport.resolve(transport)
      releaseTabs()
      storage.forEach(mock => mock.mockRestore())
    }
  })

  test('drains saved acknowledgements when discovery proves their routes', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const tickets = new Map<string, string>()
    const deferredRoutesChecked = deferred<void>()
    const listTickets = vi
      .spyOn(forkAckStorage, 'listForkAckTickets')
      .mockImplementation(async function* () {
        yield* tickets.keys()
        deferredRoutesChecked.resolve()
      })
    const storage = [
      vi
        .spyOn(forkAckStorage, 'writeForkAckTicket')
        .mockImplementation(async (_owner, key, raw) => {
          tickets.set(key, raw)
          return true
        }),
      vi.spyOn(forkAckStorage, 'readForkAckTicket').mockImplementation(async (_owner, key) => {
        return tickets.get(key) ?? null
      }),
      listTickets,
      vi.spyOn(forkAckStorage, 'removeForkAckTicket').mockImplementation(async (_owner, key) => {
        tickets.delete(key)
      }),
    ]
    const drain = createForkAcknowledgementDrain('fork-ack-reconnect')
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', threadId: 'native-source' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    let finishFirstAck!: (accepted: boolean) => void
    const firstAck = new Promise<boolean>(resolve => {
      finishFirstAck = resolve
    })
    let waitForFirstAck = true
    let acceptAcknowledgements = false
    const send = vi.fn(async (operation: RuntimeTaskForkRequest) => {
      let accepted = true
      if (operation.forkReceiptAckChildId) {
        if (waitForFirstAck) {
          waitForFirstAck = false
          accepted = await firstAck
        } else {
          accepted = acceptAcknowledgements
        }
      }
      return {
        accepted,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex' as const,
        forkOperationId: operation.forkOperationId,
      }
    })
    const transport = { forkRuntimeTask: send, supportsTurnReceipts: true }
    const runtime = { resolveRuntimeTaskForkTransport: vi.fn(async () => transport) }
    const device = {
      id: 1,
      device_id: 'device-1',
      name: 'Executor',
      status: 'online',
    } as DeviceInfo
    const oldAlias = 'device-alias'
    const runtimeInstanceId = 'proved-runtime-instance'

    try {
      await runRuntimeTaskFork('fork-ack-reconnect', request, transport, async () => {}, {
        aliases: [device.device_id],
        runtimeInstanceId,
      })
      await runRuntimeTaskFork(
        'fork-ack-reconnect',
        {
          ...request,
          source: { ...request.source, deviceId: oldAlias },
          target: { ...request.target, deviceId: oldAlias },
          lastTurnId: 'another-turn',
        },
        transport,
        async () => {}
      )
      expect(send).toHaveBeenCalledTimes(4)
      expect(tickets.size).toBe(2)
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
      drain.observe([{ ...device, status: 'offline' }], runtime, false)
      drain.observe([device], runtime, true)
      await deferredRoutesChecked.promise
      expect(runtime.resolveRuntimeTaskForkTransport).not.toHaveBeenCalled()
      drain.observe([{ ...device, name: 'Renamed Executor' }], runtime, true)
      drain.observe(
        [{ ...device, execution_target_id: oldAlias, runtime_instance_id: runtimeInstanceId }],
        runtime,
        true
      )
      await waitFor(() => expect(runtime.resolveRuntimeTaskForkTransport).toHaveBeenCalledOnce())
      expect(send).toHaveBeenCalledTimes(4)
      acceptAcknowledgements = true
      finishFirstAck(false)
      await waitFor(() => expect(tickets.size).toBe(0))
      expect(listTickets).toHaveBeenCalledTimes(2)
      expect(runtime.resolveRuntimeTaskForkTransport).toHaveBeenCalledExactlyOnceWith(
        device.device_id
      )
      expect(send).toHaveBeenCalledTimes(6)
      expect(send.mock.calls.slice(4)).toEqual([send.mock.calls[1], send.mock.calls[3]])
    } finally {
      finishFirstAck(false)
      drain.suspend()
      storage.forEach(spy => spy.mockRestore())
    }
  })

  test('retries a failed ticket when the same reply is forked again on a stable route', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const tickets = new Set<string>()
    const storage = [
      vi.spyOn(forkAckStorage, 'writeForkAckTicket').mockImplementation(async (_owner, key) => {
        tickets.add(key)
        return true
      }),
      vi.spyOn(forkAckStorage, 'removeForkAckTicket').mockImplementation(async (_owner, key) => {
        tickets.delete(key)
      }),
    ]
    const failedAck = deferred<void>()
    const warn = vi.spyOn(console, 'warn').mockImplementation(message => {
      if (message === '[Wework] Could not acknowledge accepted fork receipt') failedAck.resolve()
    })
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', threadId: 'native-source' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const accepted = async (operation: RuntimeTaskForkRequest) => ({
      accepted: true,
      source: operation.source,
      target: { ...operation.target, taskId: 'child' },
      runtime: 'codex' as const,
      forkOperationId: operation.forkOperationId,
    })
    const send = vi.fn(accepted)
    const replay = vi.fn(accepted).mockRejectedValueOnce(new Error('ACK response was lost'))
    const transport = {
      forkRuntimeTask: send,
      replayRuntimeTaskFork: replay,
      supportsTurnReceipts: true,
    }
    const consume = vi.fn(async () => {})
    const route = { aliases: ['device-1'], runtimeInstanceId: 'runtime-1' }
    try {
      await runRuntimeTaskFork('fork-ack-stable', request, transport, consume, route)
      await failedAck.promise
      expect(tickets.size).toBe(1)
      await runRuntimeTaskFork('fork-ack-stable', request, transport, consume, route)
      const original = send.mock.calls[0]![0]
      const next = send.mock.calls[1]![0]
      expect(next.forkOperationId).not.toBe(original.forkOperationId)
      expect(replay.mock.calls.map(([operation]) => operation)).toEqual([
        expect.objectContaining({
          forkOperationId: original.forkOperationId,
          forkReceiptAckChildId: 'child',
        }),
        expect.objectContaining({
          forkOperationId: original.forkOperationId,
          forkReceiptAckChildId: 'child',
        }),
        expect.objectContaining({
          forkOperationId: next.forkOperationId,
          forkReceiptAckChildId: 'child',
        }),
      ])
      await waitFor(() => expect(tickets.size).toBe(0))
    } finally {
      warn.mockRestore()
      storage.forEach(spy => spy.mockRestore())
    }
  })

  test('retires an observed fork when the standalone acknowledgement write rejects', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const owner = 'fork-ack-write-failure'
    const tickets = new Map<string, string>()
    const failedAck = deferred<void>()
    const storage = [
      vi
        .spyOn(forkAckStorage, 'writeForkAckTicket')
        .mockResolvedValue(false)
        .mockImplementationOnce(async (_owner, key, raw) => {
          // The storage can report failure after the replacement becomes visible.
          tickets.set(key, raw)
          throw new Error('Ticket durability is uncertain')
        }),
      vi.spyOn(forkAckStorage, 'readForkAckTicket').mockImplementation(async (_owner, key) => {
        return tickets.get(key) ?? null
      }),
      vi.spyOn(forkAckStorage, 'listForkAckTickets').mockImplementation(async function* () {
        yield* tickets.keys()
      }),
      vi.spyOn(forkAckStorage, 'removeForkAckTicket').mockImplementation(async (_owner, key) => {
        tickets.delete(key)
      }),
      vi.spyOn(console, 'warn').mockImplementation(message => {
        if (message === '[Wework] Could not acknowledge accepted fork receipt') failedAck.resolve()
      }),
    ]
    const device = {
      id: 1,
      device_id: 'device-1',
      name: 'Executor',
      status: 'online',
    } as DeviceInfo
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: device.device_id, taskId: 'source', threadId: 'native-source' },
      target: { deviceId: device.device_id, workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const accepted = async (operation: RuntimeTaskForkRequest) => ({
      accepted: true,
      source: operation.source,
      target: { ...operation.target, taskId: `child-${operation.forkOperationId}` },
      runtime: 'codex' as const,
      forkOperationId: operation.forkOperationId,
    })
    const pendingRecords = () =>
      Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
    let recordAtAck: string | null | undefined
    const send = vi.fn(accepted)
    const replay = vi.fn(accepted).mockImplementationOnce(async () => {
      recordAtAck = localStorage.getItem(pendingRecords()[0]!)
      throw new Error('ACK response was lost')
    })
    const transport = {
      forkRuntimeTask: send,
      replayRuntimeTaskFork: replay,
      supportsTurnReceipts: true,
    }
    const consume = vi.fn(async () => {})
    const drain = createForkAcknowledgementDrain(owner)

    try {
      await runRuntimeTaskFork(owner, request, transport, consume)
      const originalId = send.mock.calls[0]![0].forkOperationId
      const childId = `child-${originalId}`
      expect(consume).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ forkOperationId: originalId }),
        expect.objectContaining({ target: expect.objectContaining({ taskId: childId }) })
      )
      expect(JSON.parse(recordAtAck!)).toMatchObject({
        pending: null,
        acknowledgements: [{ operationId: originalId, childId }],
      })
      await failedAck.promise
      drain.observe([device], { resolveRuntimeTaskForkTransport: async () => transport }, true)
      await waitFor(() => expect(tickets.size).toBe(0))
      expect(pendingRecords()).toEqual([])
      expect(replay.mock.calls.map(([operation]) => operation)).toEqual(
        Array(2).fill(
          expect.objectContaining({ forkOperationId: originalId, forkReceiptAckChildId: childId })
        )
      )

      await runRuntimeTaskFork(owner, request, transport, consume)
      const nextId = send.mock.calls[1]![0].forkOperationId
      expect(nextId).not.toBe(originalId)
      expect(consume).toHaveBeenLastCalledWith(
        expect.objectContaining({ forkOperationId: nextId }),
        expect.objectContaining({ target: expect.objectContaining({ taskId: `child-${nextId}` }) })
      )
      await waitFor(() => expect(pendingRecords()).toEqual([]))
    } finally {
      drain.suspend()
      storage.forEach(spy => spy.mockRestore())
    }
  })

  test('releases only the operation certified as rejected before native dispatch', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', runtime: 'codex' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
      modelSelection: { modelName: 'original-model', modelType: 'runtime' },
    }
    const changed = {
      ...request,
      modelSelection: { modelName: 'changed-model', modelType: 'runtime' as const },
    }
    const send = vi.fn().mockImplementation(async operation => ({
      accepted: false,
      code: 'fork_not_dispatched',
      error: 'fork turn was not found',
      forkOperationId: operation.forkOperationId,
    }))
    send.mockResolvedValueOnce({
      accepted: false,
      code: 'bad_request',
      error: 'Outcome unavailable',
    })
    send.mockResolvedValueOnce({
      accepted: false,
      code: 'fork_not_dispatched',
      error: 'Different operation',
      forkOperationId: crypto.randomUUID(),
    })
    const transport = keyedForkTransport(send)
    const consume = vi.fn(async (_operation, result) => {
      throw new Error(result.error)
    })
    for (const error of ['Outcome unavailable', 'Different operation', 'fork turn was not found']) {
      await expect(
        runRuntimeTaskFork('fork-predispatch-test', request, transport, consume)
      ).rejects.toThrow(error)
    }
    const original = send.mock.calls[0]![0]
    expect(send.mock.calls.slice(0, 3).map(([operation]) => operation.forkOperationId)).toEqual(
      Array(3).fill(original.forkOperationId)
    )
    await expect(
      runRuntimeTaskFork('fork-predispatch-test', changed, transport, consume)
    ).rejects.toThrow('fork turn was not found')
    expect(send.mock.calls[3]![0].forkOperationId).not.toBe(original.forkOperationId)
    expect(send.mock.calls[3]![0].modelSelection).toEqual(changed.modelSelection)
  })

  test('repairs a damaged fork record only after the exact confirmation and keeps its bytes', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', runtime: 'codex' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    const send = vi
      .fn(async (operation: RuntimeTaskForkRequest) => ({
        accepted: true,
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
      }))
      .mockRejectedValueOnce(new Error('Response lost'))
    const consume = vi.fn<
      (
        request: RuntimeTaskForkRequest,
        response: { accepted: boolean; forkRecoveryToken?: string }
      ) => Promise<void>
    >(async () => {})
    const transport = keyedForkTransport(send)
    await expect(
      runRuntimeTaskFork('fork-repair-test', request, transport, consume)
    ).rejects.toThrow('Response lost')
    const [key] = Object.keys(localStorage).filter(key =>
      key.startsWith('wework.runtime-fork.pending.')
    )
    localStorage.setItem(key!, '')
    await runRuntimeTaskFork('fork-repair-test', request, transport, consume)
    const firstToken = consume.mock.calls[0]![1].forkRecoveryToken
    expect(firstToken).toMatch(/^local-pending-repair:/)
    expect(send).toHaveBeenCalledTimes(1)
    localStorage.setItem(key!, '{')
    await runRuntimeTaskFork(
      'fork-repair-test',
      { ...request, forkRecoveryToken: firstToken },
      transport,
      consume
    )
    expect(send).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(key!)).toBe('{')
    const currentToken = consume.mock.calls[1]![1].forkRecoveryToken
    expect(currentToken).not.toBe(firstToken)
    await runRuntimeTaskFork(
      'fork-repair-test',
      { ...request, forkRecoveryToken: currentToken },
      transport,
      consume
    )
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![0].forkOperationId).not.toBe(send.mock.calls[0]![0].forkOperationId)
    expect(send.mock.calls[1]![0].forkRecoveryToken).toBeUndefined()
    expect(localStorage.getItem(key!)).toBeNull()
    const [backup] = Object.keys(localStorage).filter(name => name.startsWith(`${key}.corrupt-`))
    expect(localStorage.getItem(backup!)).toBe('{')
  })

  test('retires a confirmed deleted fork and requires another click to create a new one', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'device-1', taskId: 'source', runtime: 'codex' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/project-alpha' },
      lastTurnId: 'completed-turn',
    }
    let firstFork = true
    const send = vi.fn(async (operation: RuntimeTaskForkRequest) => {
      const deleted = !operation.forkReceiptAckChildId && firstFork
      firstFork = false
      return {
        accepted: !deleted,
        ...(deleted ? { code: 'fork_child_deleted' } : {}),
        source: operation.source,
        target: { ...operation.target, taskId: 'child' },
        runtime: 'codex',
        forkOperationId: operation.forkOperationId,
      }
    })
    const consume = vi.fn(
      async (_operation: RuntimeTaskForkRequest, response: { accepted: boolean }) => {
        if (!response.accepted) throw new Error('Child deleted')
      }
    )
    const transport = keyedForkTransport(send)
    await expect(
      runRuntimeTaskFork('fork-deletion-test', request, transport, consume)
    ).rejects.toThrow('Child deleted')
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![0].forkReceiptAckChildId).toBe('child')
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
    await runRuntimeTaskFork('fork-deletion-test', request, transport, consume)
    expect(send).toHaveBeenCalledTimes(4)
    expect(send.mock.calls[2]![0].forkOperationId).not.toBe(send.mock.calls[0]![0].forkOperationId)
    await waitFor(() =>
      expect(
        Object.keys(localStorage).filter(key => key.startsWith('wework.runtime-fork.pending.'))
      ).toEqual([])
    )
  })

  test('keeps a project task globally pinned while executor refresh is stale', async () => {
    const pinRequest = deferred<void>()
    const runtimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            key: 'local:/workspace/project-alpha',
            name: 'Wegent',
            stateDeviceId: 'state-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              workspacePath: '/workspace/project-alpha',
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  threadId: 'thread-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Pinned automation target',
                  runtime: 'codex',
                  pinned: false,
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
      setRuntimeTaskPinned: vi.fn(() => pinRequest.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeTaskPinProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')
    )
    await userEvent.click(screen.getByTestId('pin-runtime-task'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('pinned')
    )
    expect(screen.getByTestId('automation-task-options')).toHaveTextContent('runtime-a')

    await act(async () => {
      pinRequest.resolve()
      await pinRequest.promise
    })
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('pinned')
    expect(screen.getByTestId('automation-task-options')).toHaveTextContent('runtime-a')
  })

  test('rolls back a project task pin when executor persistence fails', async () => {
    const pinRequest = deferred<void>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                key: 'local:/workspace/project-alpha',
                name: 'Wegent',
                stateDeviceId: 'state-device',
              },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      threadId: 'thread-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Pinned automation target',
                      runtime: 'codex',
                      pinned: false,
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          chats: [],
          totalTasks: 1,
        })
      ),
      setRuntimeTaskPinned: vi.fn(() => pinRequest.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeTaskPinProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')
    )
    await userEvent.click(screen.getByTestId('pin-runtime-task'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('pinned')
    )

    await act(async () => {
      pinRequest.reject(new Error('pin failed'))
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-error')).toHaveTextContent('failed')
    )
    expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')
    expect(screen.getByTestId('automation-task-options')).toHaveTextContent('none')
  })

  test('serializes repeated task pin mutations before applying their optimistic state', async () => {
    const pinRequest = deferred<void>()
    const unpinRequest = deferred<void>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                key: 'local:/workspace/project-alpha',
                name: 'Wegent',
                stateDeviceId: 'state-device',
              },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      threadId: 'thread-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Pinned automation target',
                      runtime: 'codex',
                      pinned: false,
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          chats: [],
          totalTasks: 1,
        })
      ),
      setRuntimeTaskPinned: vi
        .fn()
        .mockReturnValueOnce(pinRequest.promise)
        .mockReturnValueOnce(unpinRequest.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeTaskPinProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')
    )
    await userEvent.click(screen.getByTestId('pin-runtime-task'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('pinned')
    )
    await userEvent.click(screen.getByTestId('unpin-runtime-task'))

    expect(runtimeWorkApi.setRuntimeTaskPinned).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('pinned')

    await act(async () => {
      pinRequest.reject(new Error('pin failed'))
      await Promise.resolve()
    })
    await waitFor(() => expect(runtimeWorkApi.setRuntimeTaskPinned).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')

    await act(async () => {
      unpinRequest.reject(new Error('unpin failed'))
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-pin-error')).toHaveTextContent('failed')
    )
    expect(screen.getByTestId('runtime-task-pin-state')).toHaveTextContent('unpinned')
    expect(screen.getByTestId('automation-task-options')).toHaveTextContent('none')
  })

  test('keeps the runtime event subscription across local user preference updates', async () => {
    setElectronRuntime()
    window.__WEWORK_RUNTIME_CONFIG__ = {
      desktopHost: 'electron',
      runtimeMode: 'local-first',
    }
    const user = {
      id: 1,
      user_name: 'alice',
      email: 'a@b.c',
      preferences: { send_key: 'enter' as const },
    }
    const cloudConnectionValue = (connectedUser: User): CloudConnectionContextValue => ({
      ...DISCONNECTED_STATE,
      isConnected: false,
      serviceKey: 'test-disconnected',
      user: connectedUser,
      connectWithAuthorization: vi.fn(),
      refreshUser: vi.fn(),
      disconnect: vi.fn(),
    })
    const renderTree = (localUser: User) => (
      <CloudConnectionContext.Provider value={cloudConnectionValue(localUser)}>
        <WorkbenchProvider taskRouteActive user={localUser}>
          <WorkbenchProbeSessionProvider>
            <BootstrapProbe />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
      </CloudConnectionContext.Provider>
    )
    const rendered = render(renderTree(user))

    await waitFor(() => expect(localExecutorMocks.subscribeLocalExecutorEvents).toHaveBeenCalled())
    const subscriptionCount = localExecutorMocks.subscribeLocalExecutorEvents.mock.calls.length

    rendered.rerender(
      renderTree({
        ...user,
        preferences: { send_key: 'cmd_enter' },
      })
    )

    await waitFor(() => expect(screen.getByTestId('boot-state')).toHaveTextContent('alice'))
    expect(localExecutorMocks.subscribeLocalExecutorEvents).toHaveBeenCalledTimes(subscriptionCount)
  })

  test('bootstraps projects and runtime work without DB task APIs', async () => {
    const services = createWorkbenchServices()

    renderWorkbench(<BootstrapProbe />, services)

    await waitFor(() => expect(screen.getByTestId('boot-state')).toHaveTextContent('alice'))
    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(screen.getByTestId('project-count')).toHaveTextContent('0')
    expect(screen.getByTestId('runtime-total')).toHaveTextContent('3')
    expect(services.projectApi.listProjects).not.toHaveBeenCalled()
    expect(services.runtimeWorkApi?.listRuntimeWork).toHaveBeenCalledTimes(1)
  })

  test('keeps the composer blocked until an available model is selected', async () => {
    const services = createWorkbenchServices()
    function ModelReadinessProbe() {
      const workbench = useWorkbench()
      return (
        <>
          <span data-testid="composer-model-ready">
            {workbench.projectChat.isModelSelectionReady ? 'ready' : 'blocked'}
          </span>
          <button
            type="button"
            onClick={() => workbench.projectChat.onModelSelectorOpenChange?.(true)}
          >
            refresh composer models
          </button>
        </>
      )
    }
    renderWorkbench(
      <>
        <BootstrapProbe />
        <ModelReadinessProbe />
      </>,
      services
    )

    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(screen.getByTestId('composer-model-ready')).toHaveTextContent('blocked')

    vi.mocked(services.modelApi.listModels).mockResolvedValue({
      data: [{ name: 'claude-sonnet-4-5', type: 'public' }],
    })
    await userEvent.click(screen.getByText('refresh composer models'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-model-ready')).toHaveTextContent('ready')
    )
  })

  test('loads task composer catalogs after runtime work bootstrap', async () => {
    const runtimeWork = deferred<RuntimeWorkListResponse>()
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn(() => runtimeWork.promise),
      }) as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<BootstrapProbe />, services)

    await waitFor(() => expect(services.deviceApi.listDevices).toHaveBeenCalled())
    expect(services.modelApi.listModels).not.toHaveBeenCalled()
    expect(services.skillApi.listSkills).not.toHaveBeenCalled()

    runtimeWork.resolve(createRuntimeWork())

    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    await waitFor(() => expect(services.modelApi.listModels).toHaveBeenCalled())
    expect(services.skillApi.listSkills).toHaveBeenCalled()
  })

  test('does not request remote Codex apps during workbench startup', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.connectors.apps.sync') return { apps: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list') {
            return { marketplaces: [] }
          }
          if (request.method === 'plugin/installed') {
            return { marketplaces: [] }
          }
          if (request.method === 'app/list') {
            return { data: [], nextCursor: null }
          }
        }
        return {}
      }
    )

    renderStrictWorkbench(<BootstrapProbe />)

    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.filter(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
      )
    ).toHaveLength(0)
  })

  test('projects marketplace inventory changes into the composer without another list request', async () => {
    setElectronRuntime()
    const cacheKey = pluginMarketplaceCacheKey('https://cloud.example/api', 'test-token')
    const plugin: InstalledPlugin = {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'InstalledPlugin',
      metadata: { name: 'dingtalk', namespace: 'wework', labels: { id: 'ding' } },
      spec: {
        source: {
          type: 'marketplace',
          providerKey: 'wework',
          pluginKey: 'dingtalk',
          marketplace: 'wework',
        },
        displayName: '钉钉',
        description: 'DingTalk',
        enabled: true,
        installState: 'installed',
        components: emptyPluginComponents(),
      },
      status: { state: 'enabled' },
    }
    writePluginInventory(cacheKey, 'local-device', {
      installedPlugins: [plugin],
      installedPluginsFetchedAt: Date.now(),
    })
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.personal.list')
          return { marketplacePath: '/personal', plugins: [] }
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'executor.codex_home.config.read') return { enabledPluginKeys: [] }
        if (method === 'executor.plugins.links.list') return []
        if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
        if (
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
        )
          return { data: [], nextCursor: null }
        return {}
      }
    )
    renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
    })
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() => expect(getComposerApps().map(app => app.pluginKey)).toEqual(['dingtalk']))
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.some(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
      )
    ).toBe(false)
    expect(pluginApiMocks.cloudListInstalledPlugins).not.toHaveBeenCalled()

    act(() => {
      writePluginInventory(cacheKey, 'local-device', {
        installedPlugins: [{ ...plugin, spec: { ...plugin.spec, enabled: false } }],
      })
    })
    expect(getComposerApps()).toEqual([])
    act(() => {
      writePluginInventory(cacheKey, 'local-device', {
        installedPlugins: [{ ...plugin, spec: { ...plugin.spec, displayName: '钉钉新版' } }],
      })
    })
    expect(getComposerApps()[0]?.name).toBe('钉钉新版')
    act(() => {
      writePluginInventory(cacheKey, 'local-device', { installedPlugins: [] })
    })
    expect(getComposerApps()).toEqual([])
    expect(pluginApiMocks.cloudListInstalledPlugins).not.toHaveBeenCalled()
  })

  test('does not restore Codex ownership from a composer refresh after a source-only change', async () => {
    setElectronRuntime()
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    const cacheKey = pluginMarketplaceCacheKey('', '')
    const identity = 'team-market:shared-tool'
    const nativeInstalled = deferred<{ marketplaces: unknown[] }>()
    const plugin: InstalledPlugin = {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'InstalledPlugin',
      metadata: {
        name: 'shared-tool',
        namespace: 'team-market',
        labels: { id: 'shared-tool@team-market' },
      },
      spec: {
        source: {
          type: 'marketplace',
          providerKey: 'team-market',
          pluginKey: 'shared-tool',
          marketplace: 'team-market',
        },
        displayName: 'Shared Tool',
        description: 'Available from Codex and the managed store',
        enabled: true,
        installState: 'installed',
        components: emptyPluginComponents(),
      },
      status: { state: 'enabled' },
    }
    writePluginInventory(cacheKey, 'local-device', {
      installedPlugins: [plugin],
      installedPluginsFetchedAt: 1,
      localInstalledSources: { codex: [identity], store: [identity] },
      localInstalledSourceStatus: { codex: 'fulfilled', store: 'fulfilled' },
    })
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
        if (method === 'executor.plugins.personal.list')
          return { marketplacePath: '/personal', plugins: [] }
        if (method === 'executor.codex_home.config.read') return { enabledPluginKeys: [] }
        if (method === 'executor.plugins.links.list') return []
        if (method === 'executor.plugins.store.list')
          return {
            storePath: '/store',
            plugins: [
              {
                name: 'shared-tool',
                packageId: 'shared-tool@team-market',
                marketplace: 'team-market',
                enabled: true,
                pluginPath: '/store/shared-tool',
              },
            ],
          }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'app/list') return { data: [], nextCursor: null }
          if (request.method === 'plugin/installed') return nativeInstalled.promise
        }
        return {}
      }
    )

    try {
      renderWorkbench(<RuntimeTaskSkillsProbe />)
      await userEvent.click(screen.getByText('list local apps'))
      await waitFor(() =>
        expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
          'loaded:plugin:shared-tool'
        )
      )
      await waitFor(() =>
        expect(
          localExecutorMocks.requestLocalExecutor.mock.calls.some(
            ([method, params]) =>
              method === 'codex.app_server_request' &&
              (params as { method?: string }).method === 'plugin/installed'
          )
        ).toBe(true)
      )
      const snapshot = getPluginMarketplaceCache(cacheKey)!
      expect(snapshot.localInstalledSources).toMatchObject({
        codex: [identity],
        store: [identity],
      })

      act(() => {
        writePluginInventory(cacheKey, 'local-device', {
          installedPlugins: snapshot.installedPlugins,
          installedPluginsFetchedAt: snapshot.installedPluginsFetchedAt,
          localInstalledSources: { ...snapshot.localInstalledSources, codex: [] },
        })
      })
      const sourceOnlySnapshot = getPluginMarketplaceCache(cacheKey)!
      expect(sourceOnlySnapshot.installedPlugins).toEqual(snapshot.installedPlugins)
      expect(sourceOnlySnapshot.fetchedAt).toBe(snapshot.fetchedAt)
      expect(sourceOnlySnapshot.installedPluginsFetchedAt).toBe(snapshot.installedPluginsFetchedAt)
      expect(sourceOnlySnapshot.mutationRevision).toBe(snapshot.mutationRevision)

      await act(async () => {
        nativeInstalled.resolve({
          marketplaces: [
            {
              name: 'team-market',
              path: '/team-market',
              plugins: [
                {
                  name: 'shared-tool',
                  id: 'shared-tool@team-market',
                  installed: true,
                  enabled: true,
                },
              ],
            },
          ],
        })
        await new Promise(resolve => window.setTimeout(resolve, 0))
      })

      expect(getPluginMarketplaceCache(cacheKey)?.localInstalledSources).toMatchObject({
        codex: [],
        store: [identity],
      })
      expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins).toEqual(
        sourceOnlySnapshot.installedPlugins
      )
    } finally {
      now.mockRestore()
    }
  })

  test('does not let an inactive workspace provider replace the composer inventory source', async () => {
    setElectronRuntime()
    const cacheKey = pluginMarketplaceCacheKey('https://cloud.example/api', 'test-token')
    const plugin: InstalledPlugin = {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'InstalledPlugin',
      metadata: { name: 'documents', namespace: 'wework', labels: { id: 'documents' } },
      spec: {
        source: {
          type: 'marketplace',
          providerKey: 'wework',
          pluginKey: 'documents',
          marketplace: 'wework',
        },
        displayName: 'Documents',
        description: 'Create documents',
        enabled: true,
        installState: 'installed',
        components: emptyPluginComponents(),
      },
      status: { state: 'enabled' },
    }
    writePluginInventory(cacheKey, 'local-device', {
      installedPlugins: [plugin],
      installedPluginsFetchedAt: Date.now(),
    })
    localExecutorMocks.requestLocalExecutor.mockImplementation(async method => {
      if (method === 'executor.plugins.personal.list')
        return { marketplacePath: '/personal', plugins: [] }
      if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
      if (method === 'executor.codex_home.config.read') return { enabledPluginKeys: [] }
      if (method === 'executor.plugins.links.list') return []
      if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
      return {}
    })
    const cloudConnectionValue: CloudConnectionContextValue = {
      ...DISCONNECTED_STATE,
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
      serviceKey: 'test-connected',
      connectWithAuthorization: vi.fn(),
      refreshUser: vi.fn(),
      disconnect: vi.fn(),
    }
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }

    render(
      <CloudConnectionContext.Provider value={cloudConnectionValue}>
        <WorkbenchProvider
          taskRouteActive
          user={user}
          services={createWorkbenchServices()}
          composerAppsSourceActive
        >
          <WorkbenchProbeSessionProvider>
            <RuntimeTaskSkillsProbe />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
        <WorkbenchProvider
          user={user}
          services={createWorkbenchServices()}
          composerAppsSourceActive={false}
        >
          <div>inactive workspace</div>
        </WorkbenchProvider>
      </CloudConnectionContext.Provider>
    )

    await userEvent.click(screen.getByText('list local apps'))

    await waitFor(() => expect(getComposerApps().map(app => app.pluginKey)).toEqual(['documents']))
  })

  test('clears a stale composer snapshot on a successful empty read while offline', async () => {
    setElectronRuntime()
    replaceComposerApps([{ id: 'old-plugin', name: 'Old plugin', isAccessible: true }])
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'codex.app_server_request') {
          if (
            (params as { method: string }).method === 'plugin/list' ||
            (params as { method: string }).method === 'plugin/installed'
          )
            return { marketplaces: [] }
          if ((params as { method: string }).method === 'app/list')
            return { data: [], nextCursor: null }
        }
        return {}
      }
    )
    renderWorkbench(<RuntimeTaskSkillsProbe />)
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(/^loaded:$/)
    )
    expect(getComposerApps()).toEqual([])
    expect(pluginApiMocks.cloudListInstalledPlugins).not.toHaveBeenCalled()
  })

  test('revalidates account membership after uninstall while device cleanup is pending', async () => {
    setElectronRuntime()
    mockComposerDirectoryRoute(() => 'runtime-record-70')
    let cleanupPending = true
    const original = localExecutorMocks.requestLocalExecutor.getMockImplementation()!
    localExecutorMocks.requestLocalExecutor.mockImplementation(async (method, params) => {
      if (method === 'executor.plugins.store.list')
        return {
          storePath: '/store',
          plugins: cleanupPending
            ? [
                {
                  name: 'documents',
                  packageId: 'documents-package',
                  installedPluginId: 101,
                  cloudPluginId: 101,
                  marketplace: 'wegent',
                  enabled: true,
                  pluginPath: '/store/documents-package',
                },
              ]
            : [],
        }
      return original(method, params)
    })
    pluginApiMocks.cloudListInstalledPlugins.mockResolvedValue({ items: [] })
    const cacheKey = pluginMarketplaceCacheKey('https://cloud.example/api', 'test-token')
    writePluginInventory(cacheKey, 'local-device', {
      installedPlugins: [createCloudComposerPlugin('runtime-record-70')],
      installedPluginsFetchedAt: Date.now(),
    })
    removePluginMarketplaceInstallation(cacheKey, {
      installedIds: [101],
      marketplaceItemIds: [101],
      pluginKeys: ['documents'],
    })
    renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
    })

    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(/^loaded:$/)
    )
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledWith('runtime-record-70')
    expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins).toEqual([])
    expect(getComposerApps()).toEqual([])

    // Complete enrichment can refresh the timestamp before device cleanup finishes.
    await waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPluginsFetchedAt).toBeGreaterThan(0)
    )
    await userEvent.click(screen.getByText('list local apps'))
    expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins).toEqual([])
    expect(getComposerApps()).toEqual([])
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledTimes(2)

    cleanupPending = false
    await userEvent.click(screen.getByText('list local apps'))
    expect(getComposerApps()).toEqual([])
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledTimes(2)
  })

  test('routes composer inventory through the current Runtime while retaining stable cache identity', async () => {
    setElectronRuntime()
    let routeId = 'runtime-record-70'
    mockComposerDirectoryRoute(() => routeId)
    pluginApiMocks.cloudListInstalledPlugins.mockImplementation(async () => ({
      items: [createCloudComposerPlugin(routeId, routeId === 'runtime-record-70' ? 1 : 2)],
    }))
    const cacheKey = pluginMarketplaceCacheKey('https://cloud.example/api', 'test-token')
    renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
    })

    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
        'loaded:plugin:documents'
      )
    )
    expect(localExecutorMocks.requestLocalExecutor).toHaveBeenCalledWith(
      'executor.plugins.device_route',
      {
        backend_url: 'https://cloud.example',
        auth_token: 'test-token',
        device_id: 'local-device',
      }
    )
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenLastCalledWith('runtime-record-70')
    await waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPluginsFetchedAt).toBeDefined()
    )
    expect(getPluginMarketplaceCache(cacheKey)).toMatchObject({
      deviceId: 'local-device',
      installedPlugins: [
        {
          status: {
            devices: [
              { deviceId: 'local-device', state: 'installed' },
              { deviceId: 'other-runtime-record', state: 'failed' },
            ],
          },
        },
      ],
    })

    routeId = 'runtime-record-71'
    act(() => window.dispatchEvent(new Event(LOCAL_PLUGIN_SKILLS_CHANGED_EVENT)))

    await waitFor(() =>
      expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenLastCalledWith('runtime-record-71')
    )
    await waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins[0]?.status.devices).toEqual([
        expect.objectContaining({ deviceId: 'local-device', state: 'installed', attemptCount: 2 }),
        expect.objectContaining({ deviceId: 'other-runtime-record', state: 'failed' }),
      ])
    )
    expect(getPluginMarketplaceCache(cacheKey)?.deviceId).toBe('local-device')
    expect(getComposerApps().map(app => app.id)).toEqual(['plugin:documents'])
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledTimes(2)
  })

  test('reads the account inventory without stale targeting when the Runtime route becomes unavailable', async () => {
    setElectronRuntime()
    let routeAvailable = true
    mockComposerDirectoryRoute(() => {
      if (!routeAvailable) throw new Error('Runtime registration unavailable')
      return 'runtime-record-70'
    })
    pluginApiMocks.cloudListInstalledPlugins
      .mockResolvedValueOnce({ items: [createCloudComposerPlugin('runtime-record-70')] })
      .mockResolvedValue({ items: [] })
    const cacheKey = pluginMarketplaceCacheKey('https://cloud.example/api', 'test-token')
    renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
    })
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() => expect(getComposerApps().map(app => app.id)).toEqual(['plugin:documents']))
    await waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPluginsFetchedAt).toBeDefined()
    )
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenLastCalledWith('runtime-record-70')

    routeAvailable = false
    act(() => window.dispatchEvent(new Event(LOCAL_PLUGIN_SKILLS_CHANGED_EVENT)))

    await waitFor(() =>
      expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenLastCalledWith('')
    )
    await waitFor(() => expect(getComposerApps()).toEqual([]))
    expect(getPluginMarketplaceCache(cacheKey)?.deviceId).toBe('local-device')
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledTimes(2)
  })

  test.each([
    { kind: 'ordinary', directory: 'pending', message: '继续处理任务' },
    { kind: 'ordinary', directory: 'failed', message: '继续处理任务' },
    {
      kind: 'plugin',
      directory: 'pending',
      message: `${appReference({ id: 'plugin:documents', name: 'Documents' })} 生成报告`,
    },
    {
      kind: 'plugin',
      directory: 'failed',
      message: `${appReference({ id: 'plugin:documents', name: 'Documents' })} 生成报告`,
    },
  ])(
    'sends a $kind message while the composer directory is $directory',
    async ({ directory, message }) => {
      setElectronRuntime()
      mockComposerDirectoryRoute(() => 'runtime-record-70')
      const inventory = deferred<{ items: InstalledPlugin[] }>()
      pluginApiMocks.cloudListInstalledPlugins.mockReturnValue(inventory.promise)
      const runtimeWorkApi = createRuntimeWorkApiMock()
      renderWorkbench(
        <ComposerDirectorySendProbe message={message} />,
        createWorkbenchServices({ runtimeWorkApi }),
        {
          status: 'connected',
          isConnected: true,
          apiBaseUrl: 'https://cloud.example/api',
          token: 'test-token',
        }
      )
      await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalled())
      await userEvent.click(screen.getByText('list local apps'))
      await waitFor(() =>
        expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledWith('runtime-record-70')
      )
      if (directory === 'failed') {
        inventory.reject(new Error('Cloud plugin directory unavailable'))
        await waitFor(() =>
          expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
            'failed:Error: Cloud plugin directory unavailable'
          )
        )
      } else {
        expect(screen.getByTestId('composer-apps-result')).toHaveTextContent('loading')
      }

      await userEvent.click(screen.getByText('send while reading composer directory'))

      await waitFor(() =>
        expect(screen.getByTestId('composer-directory-send-result')).toHaveTextContent('sent')
      )
      expect(runtimeWorkApi.sendRuntimeMessage).toHaveBeenCalledExactlyOnceWith({
        address: {
          deviceId: 'device-1',
          workspacePath: '/workspace/project-alpha',
          taskId: 'runtime-a',
        },
        message,
      })
      expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledOnce()
      if (directory === 'pending') {
        expect(screen.getByTestId('composer-apps-result')).toHaveTextContent('loading')
        inventory.resolve({ items: [] })
        await waitFor(() =>
          expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(/^loaded:$/)
        )
      }
    }
  )

  test('keeps installed plugins available without global apps when installed membership hangs and fails', async () => {
    setElectronRuntime()
    const remoteInstalled = deferred<{ marketplaces: [] }>()
    const documentsPlugin: InstalledPlugin = {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'InstalledPlugin',
      metadata: { name: 'documents', namespace: 'default', labels: { id: '101' } },
      spec: {
        source: {
          type: 'marketplace',
          providerKey: 'wegent-market',
          pluginKey: 'documents',
        },
        displayName: 'Documents',
        description: 'Create documents',
        installState: 'installed',
        enabled: true,
        visibility: 'public',
        pluginId: 101,
        releaseId: 1001,
        manifest: { name: 'documents' },
        components: {
          skills: [],
          commands: [],
          apps: [],
          agents: [],
          hooks: [],
          mcps: [],
          lsps: [],
          monitors: [],
          bins: [],
        },
        interface: { shortDescription: 'Create documents' },
      },
      status: { state: 'enabled' },
    }
    pluginApiMocks.cloudListInstalledPlugins.mockResolvedValue({ items: [documentsPlugin] })
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.connectors.status') return { apps: [] }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list') return { marketplaces: [] }
          if (request.method === 'plugin/installed') return remoteInstalled.promise
          if (request.method === 'app/list')
            throw new Error('Composer must not discover global apps')
        }
        return {}
      }
    )
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
        status: 'connected',
        isConnected: true,
        apiBaseUrl: 'https://cloud.example/api',
        token: 'test-token',
      })

      await userEvent.click(screen.getByText('list local apps'))
      await waitFor(() =>
        expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
          'loaded:plugin:documents'
        )
      )
      expect(
        localExecutorMocks.requestLocalExecutor.mock.calls.some(
          ([method, params]) =>
            method === 'codex.app_server_request' &&
            (params as { method?: string }).method === 'app/list'
        )
      ).toBe(false)
      expect(
        localExecutorMocks.requestLocalExecutor.mock.calls.some(
          ([method, params]) =>
            method === 'codex.app_server_request' &&
            (params as { method?: string }).method === 'plugin/installed'
        )
      ).toBe(true)
      expect(getComposerApps().map(app => app.id)).toEqual(['plugin:documents'])

      remoteInstalled.reject(new Error('ChatGPT installed directory unavailable'))
      await waitFor(() =>
        expect(warning).toHaveBeenCalledWith(
          '[Wework] Failed to refresh complete plugin inventory.',
          expect.any(Error)
        )
      )
      expect(getComposerApps().map(app => app.id)).toEqual(['plugin:documents'])
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
        'loaded:plugin:documents'
      )
    } finally {
      warning.mockRestore()
    }
  })

  test('reports a composer inventory failure and accepts a fresh read after recovery', async () => {
    setElectronRuntime()
    let inventoryAvailable = false
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'runtime.tasks.list') return { projects: [], chats: [], totalTasks: 0 }
        if (
          !inventoryAvailable &&
          [
            'executor.plugins.store.list',
            'executor.plugins.personal.list',
            'executor.codex_home.config.read',
          ].includes(method)
        ) {
          throw new Error('local inventory unavailable')
        }
        if (method === 'executor.plugins.store.list') {
          return { storePath: '/store', plugins: [] }
        }
        if (method === 'executor.plugins.personal.list') {
          return { marketplacePath: '/personal', plugins: [] }
        }
        if (method === 'executor.codex_home.config.read') {
          return { enabledPluginKeys: [] }
        }
        if (method === 'codex.app_server_request') {
          if (
            (params as { method: string }).method === 'plugin/list' ||
            (params as { method: string }).method === 'plugin/installed'
          )
            return { marketplaces: [] }
          if ((params as { method: string }).method === 'app/list')
            return { data: [], nextCursor: null }
        }
        return {}
      }
    )
    renderWorkbench(<RuntimeTaskSkillsProbe />)
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(
        'failed:Error: local inventory unavailable'
      )
    )
    inventoryAvailable = true
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(/^loaded:$/)
    )
  })

  test('does not request remote Codex apps from retained workbenches', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.connectors.status') return { apps: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list') {
            return { marketplaces: [] }
          }
          if (request.method === 'plugin/installed') {
            return { marketplaces: [] }
          }
          if (request.method === 'app/list') {
            return { data: [], nextCursor: null }
          }
        }
        return {}
      }
    )

    render(
      <StrictMode>
        <WorkbenchProvider
          user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
          services={createWorkbenchServices()}
        >
          <BootstrapProbe />
        </WorkbenchProvider>
      </StrictMode>
    )

    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.filter(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
      )
    ).toHaveLength(0)
  })

  test('keeps project-space providers ready without loading task composer catalogs', async () => {
    const services = createWorkbenchServices()
    const user = userEvent.setup()

    render(
      <StrictMode>
        <WorkbenchProvider
          user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
          services={services}
          loadTaskComposerCatalogs={false}
        >
          <BootstrapProbe />
        </WorkbenchProvider>
      </StrictMode>
    )

    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(services.modelApi.listModels).not.toHaveBeenCalled()
    expect(services.skillApi.listSkills).not.toHaveBeenCalled()
    expect(services.skillApi.getTeamSkills).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Load task composer catalogs' }))

    await waitFor(() => expect(services.modelApi.listModels).toHaveBeenCalled())
    await waitFor(() => expect(services.skillApi.listSkills).toHaveBeenCalled())
    expect(services.skillApi.getTeamSkills).not.toHaveBeenCalled()
  })

  test('does not let a stale bootstrap runtime request overwrite a manual refresh', async () => {
    const bootstrapRuntimeWork = deferred<RuntimeWorkListResponse>()
    const manualRuntimeWork = createRuntimeWork({
      projects: [],
      chats: [],
      totalTasks: 4,
    })
    const listRuntimeWork = vi
      .fn()
      .mockImplementationOnce(() => bootstrapRuntimeWork.promise)
      .mockResolvedValueOnce(manualRuntimeWork)
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
    })

    renderWorkbench(<BootstrapProbe />, services)
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByRole('button', { name: 'Refresh work lists' }))
    await waitFor(() => expect(screen.getByTestId('runtime-total')).toHaveTextContent('4'))

    bootstrapRuntimeWork.resolve(createRuntimeWork({ projects: [], chats: [], totalTasks: 1 }))
    await act(async () => {
      await bootstrapRuntimeWork.promise
    })

    expect(screen.getByTestId('runtime-total')).toHaveTextContent('4')
  })

  test('does not restart cloud sync from a superseded bootstrap task read', async () => {
    const bootstrapRuntimeWork = deferred<RuntimeWorkListResponse>()
    const cloudRuntimeWork = vi.fn().mockResolvedValue(createRuntimeWork())
    const listRuntimeWork = vi
      .fn()
      .mockImplementationOnce(() => bootstrapRuntimeWork.promise)
      .mockResolvedValueOnce(createRuntimeWork({ totalTasks: 4 }))
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
      cloudBackgroundApi: { listRuntimeWork: cloudRuntimeWork },
    })

    renderWorkbench(<BootstrapProbe />, services)
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole('button', { name: 'Refresh work lists' }))
    await waitFor(() => expect(cloudRuntimeWork).toHaveBeenCalledOnce())

    await act(async () => {
      bootstrapRuntimeWork.resolve(createRuntimeWork())
      await bootstrapRuntimeWork.promise
    })
    expect(cloudRuntimeWork).toHaveBeenCalledOnce()
  })

  test('clears composer plugin apps after plugin state refresh returns no current-device installs', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.device_route')
          return { device_id: 'local-device', device_route_id: 'runtime-record-70' }
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.connectors.status') return { apps: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list' || request.method === 'plugin/installed') {
            return { marketplaces: [] }
          }
          if (request.method === 'app/list') {
            return { data: [], nextCursor: null }
          }
        }
        return {}
      }
    )
    const documentsPlugin: InstalledPlugin = {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'InstalledPlugin',
      metadata: { name: 'documents', namespace: 'default', labels: { id: '101' } },
      spec: {
        source: {
          type: 'marketplace',
          providerKey: 'wegent-market',
          pluginKey: 'documents',
        },
        displayName: 'Documents',
        description: 'Create documents',
        installState: 'installed',
        enabled: true,
        visibility: 'public',
        pluginId: 101,
        releaseId: 1001,
        manifest: { name: 'documents' },
        components: {
          skills: [],
          commands: [],
          apps: [],
          agents: [],
          hooks: [],
          mcps: [],
          lsps: [],
          monitors: [],
          bins: [],
        },
        interface: { shortDescription: 'Create documents' },
      },
      status: { state: 'enabled' },
    }
    pluginApiMocks.cloudListInstalledPlugins
      .mockResolvedValueOnce({ items: [documentsPlugin] })
      .mockResolvedValue({ items: [] })

    renderWorkbench(<RuntimeTaskSkillsProbe />, createWorkbenchServices(), {
      status: 'connected',
      isConnected: true,
      apiBaseUrl: 'https://cloud.example/api',
      token: 'test-token',
    })

    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() => expect(getComposerApps().map(app => app.id)).toContain('plugin:documents'))
    expect(pluginApiMocks.cloudListInstalledPlugins).toHaveBeenCalledWith('runtime-record-70')
    await waitFor(() =>
      expect(localExecutorMocks.requestLocalExecutor).toHaveBeenCalledWith(
        'runtime.connectors.status'
      )
    )
    expect(listWegentInstalledConnectorApps).toHaveBeenCalled()
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.some(
        ([method]) => method === 'runtime.connectors.apps.sync'
      )
    ).toBe(false)

    act(() => {
      window.dispatchEvent(new Event(LOCAL_PLUGIN_SKILLS_CHANGED_EVENT))
    })

    await waitFor(() => expect(getComposerApps()).toEqual([]))
  })

  test('coalesces repeated local plugin change events into one composer refresh', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.connectors.status') return { apps: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list') {
            return { marketplaces: [] }
          }
          if (request.method === 'plugin/installed') {
            return { marketplaces: [] }
          }
          if (request.method === 'app/list') {
            return { data: [], nextCursor: null }
          }
        }
        return {}
      }
    )

    renderWorkbench(<RuntimeTaskSkillsProbe />)

    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(
        localExecutorMocks.requestLocalExecutor.mock.calls.some(
          ([method, params]) =>
            method === 'codex.app_server_request' &&
            (params as { method?: string }).method === 'plugin/installed'
        )
      ).toBe(true)
    )
    await new Promise(resolve => window.setTimeout(resolve, 300))
    localExecutorMocks.requestLocalExecutor.mockClear()

    act(() => {
      for (let index = 0; index < 11; index += 1) {
        window.dispatchEvent(new Event(LOCAL_PLUGIN_SKILLS_CHANGED_EVENT))
      }
    })

    const pluginInstalledRequestCount = () =>
      localExecutorMocks.requestLocalExecutor.mock.calls.filter(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'plugin/installed'
      ).length
    await waitFor(() => expect(pluginInstalledRequestCount()).toBe(1))
    await new Promise(resolve => window.setTimeout(resolve, 300))
    expect(pluginInstalledRequestCount()).toBe(1)
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.some(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
      )
    ).toBe(false)
  })

  test('loads missing project packages despite fresh membership and projects them after switching', async () => {
    writePluginInventory(pluginMarketplaceCacheKey('', ''), 'local-device', {
      installedPlugins: [],
      installedPluginsFetchedAt: Date.now(),
    })
    const alphaLoad = deferred<{ marketplaces: unknown[] }>()
    const appsLoad = deferred<{ data: LocalDeviceApp[]; nextCursor: null }>()
    const installedMarketplace = {
      name: 'team-market',
      path: '/tmp/team-market',
      interface: { displayName: 'Team Market' },
      plugins: [
        {
          name: 'alpha-plugin',
          id: 'alpha-plugin',
          installed: true,
          enabled: false,
          interface: { displayName: 'Alpha Plugin' },
        },
        {
          name: 'beta-plugin',
          id: 'beta-plugin',
          installed: true,
          enabled: false,
          interface: { displayName: 'Beta Plugin' },
        },
      ],
    }
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.personal.list')
          return { marketplacePath: '/personal', plugins: [] }
        if (method === 'executor.codex_home.config.read') return { enabledPluginKeys: [] }
        if (method === 'executor.plugins.links.list') return []
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (method === 'codex.app_server_request') {
          const request = params as { method?: string }
          if (request.method === 'plugin/list') {
            return { marketplaces: [installedMarketplace] }
          }
          if (request.method === 'app/list') {
            return appsLoad.promise
          }
          if (request.method === 'plugin/installed') {
            return alphaLoad.promise
          }
        }
        return {}
      }
    )
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                id: 7,
                key: 'project:7',
                name: 'Alpha',
                source: 'local_project',
                aiSettings: {
                  plugins: [
                    {
                      id: 'alpha-plugin@team-market',
                      pluginName: 'alpha-plugin',
                      marketplaceId: 'team-market',
                      displayName: 'Alpha Plugin',
                    },
                  ],
                },
              },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
            {
              project: {
                id: 8,
                key: 'project:8',
                name: 'Beta',
                source: 'local_project',
                aiSettings: {
                  plugins: [
                    {
                      id: 'beta-plugin@team-market',
                      pluginName: 'beta-plugin',
                      marketplaceId: 'team-market',
                      displayName: 'Beta Plugin',
                    },
                  ],
                },
              },
              deviceWorkspaces: [
                {
                  id: 33,
                  projectId: 8,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectWorkPreferenceProbe />, services)

    await screen.findByText('select project 7 workspace 22')
    setElectronRuntime()
    await userEvent.click(screen.getByText('select project 7 workspace 22'))
    await userEvent.click(screen.getByText('list local apps'))
    await waitFor(() =>
      expect(
        localExecutorMocks.requestLocalExecutor.mock.calls.some(
          ([method, params]) =>
            method === 'codex.app_server_request' &&
            (params as { method?: string }).method === 'plugin/installed'
        )
      ).toBe(true)
    )

    await userEvent.click(screen.getByText('select project 8'))
    await act(async () => {
      alphaLoad.resolve({ marketplaces: [installedMarketplace] })
      await alphaLoad.promise
    })

    await waitFor(() =>
      expect(getComposerApps().map(app => app.id)).toEqual(['plugin:beta-plugin'])
    )
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.filter(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'plugin/installed'
      )
    ).toHaveLength(1)
    // Membership must publish before the independent authorization directory settles.
    await act(async () => {
      appsLoad.resolve({ data: [], nextCursor: null })
      await appsLoad.promise
    })
    expect(getComposerApps().map(app => app.id)).toEqual(['plugin:beta-plugin'])
  })

  test('starts a fresh blank chat with a requested loaded skill selected', async () => {
    const services = createWorkbenchServices({
      skillApi: {
        listSkills: vi.fn().mockResolvedValue([
          {
            id: 101,
            name: 'sites-building',
            namespace: 'sites',
            description: 'Build websites with Sites',
            is_active: true,
            is_public: false,
            user_id: 1,
          },
        ]),
        getTeamSkills: vi.fn().mockResolvedValue({ skills: [], preload_skills: [] }),
      },
    })
    renderWorkbench(<StartSkillChatProbe />, services)
    await waitFor(() =>
      expect(screen.getByTestId('available-skill-names')).toHaveTextContent('sites-building')
    )

    await userEvent.click(screen.getByRole('button', { name: 'start sites chat' }))

    expect(screen.getByTestId('skill-chat-start-result')).toHaveTextContent('started')
    expect(screen.getByTestId('skill-chat-key')).toHaveTextContent('1')
    expect(screen.getByTestId('selected-skill-refs')).toHaveTextContent(
      'sites:sites-building:false'
    )
    expect(screen.getByTestId('skill-chat-input')).toHaveTextContent('')
  })

  test('starts a fresh blank chat with a requested local skill mentioned', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (
          method === 'codex.app_server_request' &&
          params &&
          typeof params === 'object' &&
          (params as { method?: unknown }).method === 'skills/list'
        ) {
          return {
            data: [
              {
                cwd: '',
                skills: [
                  {
                    name: 'sites:sites-building',
                    description: 'Build websites with Sites',
                    path: '/Users/alice/.codex/plugins/sites/skills/sites-building/SKILL.md',
                    scope: 'user',
                    source: 'codex-plugin',
                    enabled: true,
                  },
                ],
                errors: [],
              },
            ],
          }
        }
        return {}
      }
    )

    renderWorkbench(<StartSkillChatProbe />)

    await userEvent.click(screen.getByRole('button', { name: 'start sites chat' }))

    await waitFor(() =>
      expect(screen.getByTestId('skill-chat-start-result')).toHaveTextContent('started')
    )
    expect(screen.getByTestId('skill-chat-key')).toHaveTextContent('1')
    expect(screen.getByTestId('selected-skill-refs')).toHaveTextContent('')
    expect(screen.getByTestId('skill-chat-input')).toHaveTextContent(
      '[$sites](/Users/alice/.codex/plugins/sites/skills/sites-building/SKILL.md)'
    )
    expect(localExecutorMocks.requestLocalExecutor).toHaveBeenCalledWith(
      'codex.app_server_request',
      {
        method: 'skills/list',
        params: { cwds: [], forceReload: true },
      }
    )
  })

  test('does not leave the current view when a requested skill is unavailable', async () => {
    renderWorkbench(<StartSkillChatProbe />)
    window.history.pushState({}, '', '/sites')

    await userEvent.click(screen.getByRole('button', { name: 'start sites chat' }))

    await waitFor(() =>
      expect(screen.getByTestId('skill-chat-start-result')).toHaveTextContent('missing')
    )
    expect(screen.getByTestId('skill-chat-key')).toHaveTextContent('0')
    expect(window.location.pathname).toBe('/sites')
  })

  test('does not poll runtime work after bootstrap', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const emptyRuntimeWork = createRuntimeWork({
        projects: [],
        chats: [],
        totalTasks: 0,
      })
      const refreshedRuntimeWork = createRuntimeWork({
        projects: [
          {
            project: { id: 7, name: 'Wegent' },
            deviceWorkspaces: [
              {
                id: 22,
                projectId: 7,
                deviceId: 'device-1',
                deviceName: 'Project Device',
                deviceStatus: 'online',
                workspacePath: '/workspace/project-alpha',
                mapped: true,
                available: true,
                tasks: [
                  {
                    taskId: 'runtime-created-elsewhere',
                    workspacePath: '/workspace/project-alpha',
                    title: 'Created elsewhere',
                    runtime: 'codex',
                  },
                ],
              },
            ],
            totalTasks: 1,
          },
        ],
        chats: [],
        totalTasks: 1,
      })
      const listRuntimeWork = vi
        .fn()
        .mockResolvedValueOnce(emptyRuntimeWork)
        .mockResolvedValue(refreshedRuntimeWork)
      const services = createWorkbenchServices({
        runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
      })

      renderWorkbench(<BootstrapProbe />, services)

      await waitFor(() => expect(screen.getByTestId('runtime-total')).toHaveTextContent('0'))
      expect(listRuntimeWork).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })

      expect(listRuntimeWork).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('runtime-total')).toHaveTextContent('0')
    } finally {
      vi.useRealTimers()
    }
  })

  test('marks successful empty cloud devices as empty instead of unavailable', async () => {
    const services = createWorkbenchServices({
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
      },
    })

    renderWorkbench(<CloudWorkStatusProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('empty')
    )
    expect(screen.getByTestId('cloud-work-devices-check')).toHaveTextContent('empty')
    expect(screen.getByTestId('cloud-work-error')).toHaveTextContent('')
  })

  test('keeps available status during refresh and becomes unavailable when backend reads fail', async () => {
    const teamsRefresh = deferred<Team[]>()
    const devicesRefresh = deferred<DeviceInfo[]>()
    const runtimeWorkRefresh = deferred<RuntimeWorkListResponse>()
    const services = createWorkbenchServices({
      cloudBackgroundApi: {
        listTeams: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockImplementationOnce(() => teamsRefresh.promise),
        listDevices: vi
          .fn()
          .mockResolvedValueOnce([
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ])
          .mockImplementationOnce(() => devicesRefresh.promise),
        listRuntimeWork: vi
          .fn()
          .mockResolvedValueOnce({ projects: [], chats: [], totalTasks: 0 })
          .mockImplementationOnce(() => runtimeWorkRefresh.promise),
      },
    })

    renderWorkbench(
      <>
        <CloudWorkStatusProbe />
        <BootstrapProbe />
      </>,
      services
    )

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('available')
    )

    await userEvent.click(screen.getByRole('button', { name: 'Refresh devices' }))
    expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('available')

    await act(async () => {
      teamsRefresh.reject(new Error('backend unavailable'))
      devicesRefresh.reject(new Error('backend unavailable'))
      runtimeWorkRefresh.reject(new Error('backend unavailable'))
    })

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('unavailable')
    )
    expect(screen.getByTestId('cloud-work-error')).toHaveTextContent('backend unavailable')
  })

  test('keeps unavailable status during refresh and becomes available after backend recovery', async () => {
    const teamsRefresh = deferred<Team[]>()
    const devicesRefresh = deferred<DeviceInfo[]>()
    const runtimeWorkRefresh = deferred<RuntimeWorkListResponse>()
    const services = createWorkbenchServices({
      cloudBackgroundApi: {
        listTeams: vi
          .fn()
          .mockRejectedValueOnce(new Error('backend unavailable'))
          .mockImplementationOnce(() => teamsRefresh.promise),
        listDevices: vi
          .fn()
          .mockRejectedValueOnce(new Error('backend unavailable'))
          .mockImplementationOnce(() => devicesRefresh.promise),
        listRuntimeWork: vi
          .fn()
          .mockRejectedValueOnce(new Error('backend unavailable'))
          .mockImplementationOnce(() => runtimeWorkRefresh.promise),
      },
    })

    renderWorkbench(
      <>
        <CloudWorkStatusProbe />
        <BootstrapProbe />
      </>,
      services
    )

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('unavailable')
    )

    await userEvent.click(screen.getByRole('button', { name: 'Refresh devices' }))
    expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('unavailable')

    await act(async () => {
      teamsRefresh.resolve([])
      devicesRefresh.resolve([
        createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
      ])
      runtimeWorkRefresh.resolve({ projects: [], chats: [], totalTasks: 0 })
    })

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('available')
    )
    expect(screen.getByTestId('cloud-work-error')).toHaveTextContent('')
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await i18n.changeLanguage('zh-CN')
  })

  test('does not let a stale cloud refresh remove a newer local runtime task', async () => {
    const cloudRuntimeWork = deferred<RuntimeWorkListResponse>()
    const emptyRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const refreshedRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-new-local',
                  workspacePath: '/workspace/project-alpha',
                  title: 'New local task',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      totalTasks: 1,
    })
    const listRuntimeWork = vi
      .fn()
      .mockResolvedValueOnce(emptyRuntimeWork)
      .mockResolvedValue(refreshedRuntimeWork)
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn(() => cloudRuntimeWork.promise),
      },
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByText('refresh work lists'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('New local task')
    )

    await act(async () => {
      cloudRuntimeWork.resolve({ projects: [], chats: [], totalTasks: 0 })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('New local task')
    )
  })

  test('does not let an older work-list refresh erase a queued task status', async () => {
    const staleRefresh = deferred<RuntimeWorkListResponse>()
    const latestRefresh = deferred<RuntimeWorkListResponse>()
    const runtimeWorkWithStatus = (status: 'active' | 'queued', queuePosition?: number) =>
      createRuntimeWork({
        projects: [
          {
            project: { id: 7, name: 'Wegent' },
            deviceWorkspaces: [
              {
                id: 22,
                projectId: 7,
                deviceId: 'device-1',
                deviceName: 'Project Device',
                deviceStatus: 'online',
                workspacePath: '/workspace/project-alpha',
                mapped: true,
                available: true,
                tasks: [
                  {
                    taskId: 'runtime-queued',
                    workspacePath: '/workspace/project-alpha',
                    title: 'Queued task',
                    runtime: 'codex',
                    running: false,
                    status,
                    queuePosition,
                  },
                ],
              },
            ],
            totalTasks: 1,
          },
        ],
        totalTasks: 1,
      })
    const queuedRuntimeWork = runtimeWorkWithStatus('queued', 1)
    const listRuntimeWork = vi
      .fn()
      .mockResolvedValueOnce(queuedRuntimeWork)
      .mockImplementationOnce(() => staleRefresh.promise)
      .mockImplementationOnce(() => latestRefresh.promise)
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-statuses')).toHaveTextContent('queued')
    )
    await userEvent.click(screen.getByText('refresh work lists'))
    await userEvent.click(screen.getByText('refresh work lists'))

    await act(async () => {
      latestRefresh.resolve(queuedRuntimeWork)
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-statuses')).toHaveTextContent('queued')
    )

    await act(async () => {
      staleRefresh.resolve(runtimeWorkWithStatus('active'))
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-statuses')).toHaveTextContent('queued')
    )
  })

  test('does not let a stale cloud refresh roll back a generated runtime task title', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const cloudRuntimeWork = deferred<RuntimeWorkListResponse>()
    const localRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: '解决冲突',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      totalTasks: 1,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(localRuntimeWork),
      }),
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn(() => cloudRuntimeWork.promise),
      },
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('解决冲突')
    )
    await waitFor(() => expect(streamHandlers.onRuntimeTaskTitleUpdated).toBeDefined())

    act(() => {
      streamHandlers.onRuntimeTaskTitleUpdated?.({
        taskId: 'runtime-a',
        subtaskId: 'friendly-title',
        deviceId: 'device-1',
        title: '解决分支冲突',
      })
    })
    expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('解决分支冲突')

    await act(async () => {
      cloudRuntimeWork.resolve(localRuntimeWork)
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('解决分支冲突')
    )
    expect(screen.getByTestId('runtime-task-titles')).not.toHaveTextContent('解决冲突')
  })

  test('cancels an in-flight cloud sync before a manual device refresh', async () => {
    const runtimeWork = deferred<RuntimeWorkListResponse>()
    const manualDevices = deferred<DeviceInfo[]>()
    const runtimeSignals: AbortSignal[] = []
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([
        createDevice({ device_id: 'current-device', device_type: 'remote', is_default: false }),
      ])
      .mockImplementationOnce(() => manualDevices.promise)
    const listRuntimeWork = vi.fn((requestOptions?: { signal?: AbortSignal }) => {
      if (requestOptions?.signal) runtimeSignals.push(requestOptions.signal)
      return runtimeWork.promise
    })
    const services = createWorkbenchServices({
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices,
        listRuntimeWork,
      },
    })

    renderWorkbench(<BootstrapProbe />, services)
    await waitFor(() =>
      expect(screen.getByTestId('device-ids')).toHaveTextContent('current-device')
    )

    await userEvent.click(screen.getByRole('button', { name: 'Refresh devices' }))
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2))
    expect(runtimeSignals[0]?.aborted).toBe(true)
    expect(runtimeSignals[1]?.aborted).toBe(false)
    await act(async () => {
      runtimeWork.resolve({ projects: [], chats: [], totalTasks: 0 })
      await Promise.resolve()
      manualDevices.resolve([
        createDevice({ device_id: 'refreshed-device', device_type: 'remote', is_default: false }),
      ])
    })

    await waitFor(() =>
      expect(screen.getByTestId('device-ids')).toHaveTextContent('refreshed-device')
    )
  })

  test('does not leave cloud work stuck syncing when a sync is superseded', async () => {
    const runtimeWork = deferred<RuntimeWorkListResponse>()
    const services = createWorkbenchServices({
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn(() => runtimeWork.promise),
      },
    })

    renderWorkbench(
      <>
        <CloudWorkStatusProbe />
        <BootstrapProbe />
      </>,
      services
    )

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('syncing')
    )

    await userEvent.click(screen.getByRole('button', { name: 'Refresh devices' }))
    await act(async () => {
      runtimeWork.resolve({ projects: [], chats: [], totalTasks: 0 })
      await runtimeWork.promise
    })

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).not.toHaveTextContent('syncing')
    )
  })

  test('does not leave cloud work stuck syncing when a task is archived mid-sync', async () => {
    const runtimeWork = deferred<RuntimeWorkListResponse>()
    const runtimeWorkApi = createRuntimeWorkApiMock()
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn(() => runtimeWork.promise),
      },
    })

    renderWorkbench(
      <>
        <CloudWorkStatusProbe />
        <ArchiveRemoteRuntimeTaskProbe />
      </>,
      services
    )

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).toHaveTextContent('syncing')
    )

    await userEvent.click(screen.getByText('archive remote task'))
    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))

    await waitFor(() =>
      expect(screen.getByTestId('cloud-work-availability')).not.toHaveTextContent('syncing')
    )
  })

  test('restores cached remote task summaries when the device is offline at startup', async () => {
    writeCachedRemoteRuntimeWork(workbenchCacheScope(JSON.stringify(['', 1]), 1), {
      projects: [
        {
          project: { key: '/srv/Wegent', name: 'Remote Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '10.201.3.200',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/srv/Wegent',
              tasks: [
                {
                  taskId: 'remote-cached-task',
                  workspacePath: '/srv/Wegent',
                  title: 'Cached remote task',
                  runtime: 'codex',
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue({
          projects: [
            {
              project: {
                key: 'remote-project-id',
                sidebarStateKey: 'remote-project-id',
                name: 'Remote Wegent',
                kind: 'remote',
                source: 'remote_project',
                stateDeviceId: 'local-device',
              },
              deviceWorkspaces: [
                {
                  deviceId: 'remote-device',
                  deviceName: '127.0.0.1',
                  deviceStatus: 'offline',
                  available: false,
                  workspacePath: '/srv/Wegent',
                  workspaceSource: 'remote',
                  remoteHostId: 'remote-device',
                  mapped: true,
                  tasks: [],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 0,
        }),
      }),
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            id: 2,
            device_id: 'remote-device',
            name: '10.201.3.200',
            status: 'offline',
            is_default: false,
            device_type: 'remote',
          }),
        ]),
        listRuntimeWork: vi.fn().mockResolvedValue({
          projects: [],
          chats: [],
          totalTasks: 0,
        }),
      },
    })

    renderWorkbench(<RemoteRuntimeCacheProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('cached-runtime-task-titles')).toHaveTextContent(
        'Cached remote task'
      )
    )
    expect(screen.getByTestId('cached-runtime-workspace-availability')).toHaveTextContent('false')
    expect(screen.getByTestId('cached-runtime-device-names')).toHaveTextContent('10.201.3.200')
  })

  test('hides remote work on disconnect and restores it when the cloud reconnects', async () => {
    writeCachedRemoteRuntimeWork(workbenchCacheScope(JSON.stringify(['/api', 1]), 1), {
      projects: [
        {
          project: { key: '/srv/Wegent', name: 'Remote Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '10.201.3.200',
              deviceStatus: 'offline',
              available: false,
              workspacePath: '/srv/Wegent',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              tasks: [
                {
                  taskId: 'remote-cached-task',
                  workspacePath: '/srv/Wegent',
                  title: 'Cached remote task',
                  runtime: 'codex',
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    })
    const localRuntimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'remote-project-id',
            sidebarStateKey: 'remote-project-id',
            name: 'Remote Wegent',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '127.0.0.1',
              deviceStatus: 'offline',
              available: false,
              workspacePath: '/srv/Wegent',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
        {
          project: { key: 'local-project-id', name: 'Local Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'local-device',
              deviceName: 'Local Mac',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/Users/alice/Wegent',
              workspaceSource: 'local',
              mapped: true,
              tasks: [
                {
                  taskId: 'local-task',
                  workspacePath: '/Users/alice/Wegent',
                  title: 'Local task',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const createServices = (connected: boolean) =>
      createWorkbenchServices({
        deviceApi: {
          listDevices: vi.fn().mockResolvedValue([
            createDevice({
              device_id: 'local-device',
              name: 'Local Mac',
              device_type: 'local',
            }),
          ]),
        } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
        runtimeWorkApi: createRuntimeWorkApiMock({
          listRuntimeWork: vi.fn().mockResolvedValue(localRuntimeWork),
        }),
        cloudBackgroundApi: connected
          ? {
              listTeams: vi.fn().mockResolvedValue([]),
              listDevices: vi.fn().mockResolvedValue([
                createDevice({
                  id: 2,
                  device_id: 'remote-device',
                  name: '10.201.3.200',
                  status: 'offline',
                  is_default: false,
                  device_type: 'remote',
                }),
              ]),
              listRuntimeWork: vi.fn().mockResolvedValue({
                projects: [],
                chats: [],
                totalTasks: 0,
              }),
            }
          : undefined,
      })
    const renderTree = (services: WorkbenchServices) => (
      <WorkbenchProvider
        taskRouteActive
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
      >
        <WorkbenchProbeSessionProvider>
          <RemoteRuntimeCacheProbe />
        </WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    )
    const disconnectedServices = createServices(false)
    const connectedServices = createServices(true)
    const rendered = render(renderTree(disconnectedServices))

    await waitFor(() =>
      expect(screen.getByTestId('cached-runtime-project-names')).toHaveTextContent('Local Wegent')
    )
    expect(screen.getByTestId('cached-runtime-project-names')).not.toHaveTextContent(
      'Remote Wegent'
    )
    expect(screen.getByTestId('cached-runtime-task-titles')).toHaveTextContent('Local task')
    expect(screen.getByTestId('cached-runtime-task-titles')).not.toHaveTextContent(
      'Cached remote task'
    )

    rendered.rerender(renderTree(connectedServices))

    await waitFor(() =>
      expect(screen.getByTestId('cached-runtime-project-names')).toHaveTextContent('Remote Wegent')
    )
    expect(screen.getByTestId('cached-runtime-task-titles')).toHaveTextContent('Cached remote task')
    expect(screen.getByTestId('cached-runtime-device-names')).toHaveTextContent('10.201.3.200')

    rendered.rerender(renderTree(disconnectedServices))

    await waitFor(() => {
      expect(screen.getByTestId('cached-runtime-project-names')).not.toHaveTextContent(
        'Remote Wegent'
      )
      expect(screen.getByTestId('cached-runtime-task-titles')).not.toHaveTextContent(
        'Cached remote task'
      )
    })

    rendered.rerender(renderTree(connectedServices))

    await waitFor(() =>
      expect(screen.getByTestId('cached-runtime-task-titles')).toHaveTextContent(
        'Cached remote task'
      )
    )
  })

  test('keeps confirmed offline status when an online event cannot be verified', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([createDevice({ status: 'offline' })])
      .mockRejectedValue(new Error('network unavailable'))
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceStatusProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('offline'))

    await act(async () => {
      streamHandlers.onDeviceOnline?.({
        device_id: 'device-1',
        name: 'Project Device',
      })
    })

    expect(screen.getByTestId('device-status')).toHaveTextContent('offline')
  })

  test.each(['online', 'status'] as const)(
    'confirms %s relay events before replacing discovered offline status',
    async event => {
      let streamHandlers: ChatStreamHandlers = {}
      const discovery = deferred<DeviceInfo[]>()
      const listDevices = vi
        .fn()
        .mockResolvedValueOnce([createDevice({ status: 'offline' })])
        .mockReturnValueOnce(discovery.promise)
        .mockResolvedValue([createDevice({ status: 'online' })])
      const services = createWorkbenchServices({
        deviceApi: { listDevices } as unknown as WorkbenchServices['deviceApi'],
        chatStream: {
          subscribe: (handlers: ChatStreamHandlers) => {
            streamHandlers = handlers
            return vi.fn()
          },
        } as unknown as WorkbenchServices['chatStream'],
      })
      renderWorkbench(<DeviceStatusProbe />, services)
      await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('offline'))
      const emit = () =>
        event === 'online'
          ? streamHandlers.onDeviceOnline?.({ device_id: 'device-1' })
          : streamHandlers.onDeviceStatus?.({ device_id: 'device-1', status: 'online' })
      await act(async () => {
        emit()
      })
      await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2))
      expect(screen.getByTestId('device-status')).toHaveTextContent('offline')
      await act(async () => {
        discovery.resolve([createDevice({ status: 'offline' })])
      })
      expect(screen.getByTestId('device-status')).toHaveTextContent('offline')
      await act(async () => {
        emit()
      })
      await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('online'))
    }
  )

  test('applies slot updates without refreshing the full device list', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValue([createDevice({ slot_used: 0, slot_max: 1, running_tasks: [] })])
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceSlotProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-slot')).toHaveTextContent('0/1:none'))
    const callsBeforeEvent = listDevices.mock.calls.length

    await act(async () => {
      streamHandlers.onDeviceSlotUpdate?.({
        device_id: 'device-1',
        slot_used: 1,
        slot_max: 3,
        running_tasks: [{ task_id: 42 }],
      })
    })

    expect(screen.getByTestId('device-slot')).toHaveTextContent('1/3:42')
    expect(listDevices).toHaveBeenCalledTimes(callsBeforeEvent)
  })

  test('keeps the last confirmed online state when an offline event refresh fails', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([createDevice({ status: 'online' })])
      .mockRejectedValue(new Error('network unavailable'))
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceStatusProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('online'))

    await act(async () => {
      streamHandlers.onDeviceOffline?.({ device_id: 'device-1' })
    })

    expect(screen.getByTestId('device-status')).toHaveTextContent('online')
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2))
  })

  test('applies an offline state after device discovery confirms it', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([createDevice({ status: 'online' })])
      .mockResolvedValueOnce([createDevice({ status: 'offline' })])
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceStatusProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('online'))

    await act(async () => {
      streamHandlers.onDeviceOffline?.({ device_id: 'device-1' })
    })

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('offline'))
  })

  test('keeps the last confirmed online state when an offline status event refresh fails', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([createDevice({ status: 'online' })])
      .mockRejectedValue(new Error('network unavailable'))
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceStatusProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('online'))

    await act(async () => {
      streamHandlers.onDeviceStatus?.({ device_id: 'device-1', status: 'offline' })
    })

    expect(screen.getByTestId('device-status')).toHaveTextContent('online')
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2))
  })

  test('applies an offline state after an offline status event is confirmed', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers = handlers
      return vi.fn()
    })
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce([createDevice({ status: 'online' })])
      .mockResolvedValueOnce([createDevice({ status: 'offline' })])
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<DeviceStatusProbe />, services)

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('online'))

    await act(async () => {
      streamHandlers.onDeviceStatus?.({ device_id: 'device-1', status: 'offline' })
    })

    await waitFor(() => expect(screen.getByTestId('device-status')).toHaveTextContent('offline'))
  })

  test('keeps shared runtime connections alive when another workbench unmounts', async () => {
    const socketClient = {
      ensureConnected: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    }
    const projectChatClient = {
      subscribe: vi.fn(),
      send: vi.fn(),
      dispose: vi.fn(),
    }
    const services = createWorkbenchServices({
      socketClient,
      projectChatClient,
    } as Partial<WorkbenchServices>)
    const first = renderWorkbench(<BootstrapProbe />, services)
    const second = renderWorkbench(<BootstrapProbe />, services)
    try {
      await waitFor(() => expect(socketClient.ensureConnected).toHaveBeenCalled())
      first.unmount()
      expect(socketClient.dispose).not.toHaveBeenCalled()
      expect(projectChatClient.dispose).not.toHaveBeenCalled()
    } finally {
      first.unmount()
      second.unmount()
    }
    await waitFor(() => expect(socketClient.dispose).toHaveBeenCalledTimes(1))
    expect(projectChatClient.dispose).toHaveBeenCalledTimes(1)
  })

  test('ensures the chat socket is connected while mounted', async () => {
    const socketClient = {
      ensureConnected: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    }
    const services = createWorkbenchServices({
      socketClient,
    } as Partial<WorkbenchServices>)

    const { unmount } = renderWorkbench(<BootstrapProbe />, services)

    await waitFor(() => expect(socketClient.ensureConnected).toHaveBeenCalledTimes(1))
    expect(socketClient.dispose).not.toHaveBeenCalled()

    unmount()

    await waitFor(() => expect(socketClient.dispose).toHaveBeenCalledTimes(1))
  })

  test('disposes the project chat socket while unmounting', async () => {
    const projectChatClient = {
      subscribe: vi.fn(),
      send: vi.fn(),
      dispose: vi.fn(),
    }
    const services = createWorkbenchServices({ projectChatClient } as Partial<WorkbenchServices>)

    const { unmount } = renderWorkbench(<BootstrapProbe />, services)
    unmount()

    await waitFor(() => expect(projectChatClient.dispose).toHaveBeenCalledTimes(1))
  })

  test('keeps newly selected project execution preferences isolated by project', async () => {
    const updateCurrentUser = vi.fn().mockResolvedValue({})
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, key: 'project:7', name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
            {
              project: { id: 8, key: 'project:8', name: 'Docs' },
              deviceWorkspaces: [
                {
                  id: 33,
                  projectId: 8,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    })

    renderWorkbench(<ProjectWorkPreferenceProbe />, services)

    await waitFor(() =>
      expect(screen.getByText('select project 7 workspace 22')).toBeInTheDocument()
    )
    await userEvent.click(screen.getByText('select project 7 workspace 22'))
    await waitFor(() => expect(screen.getByTestId('current-project-id')).toHaveTextContent('7'))
    await userEvent.click(screen.getByText('use worktree'))
    await userEvent.click(screen.getByText('select alpha'))

    await waitFor(() =>
      expect(updateCurrentUser).toHaveBeenLastCalledWith({
        preferences: expect.objectContaining({
          wework_project_work_preferences: expect.objectContaining({
            'project:7:workspace:22': {
              executionMode: 'git_worktree',
              worktreeBranch: 'feature/alpha',
            },
          }),
        }),
      })
    )

    await userEvent.click(screen.getByText('select project 8'))

    await waitFor(() => expect(screen.getByTestId('current-project-id')).toHaveTextContent('8'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('current_workspace')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('')

    await userEvent.click(screen.getByText('use worktree'))
    await userEvent.click(screen.getByText('select beta'))
    await userEvent.click(screen.getByText('select project 7 workspace 22'))

    await waitFor(() => expect(screen.getByTestId('current-project-id')).toHaveTextContent('7'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('git_worktree')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/alpha')

    await userEvent.click(screen.getByText('select project 8'))

    await waitFor(() => expect(screen.getByTestId('current-project-id')).toHaveTextContent('8'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('git_worktree')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/beta')
  })

  test('restores launch preferences independently for DeviceWorkspaces in one project', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, key: 'project:7', name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [],
                },
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
    })
    const user: User = {
      id: 1,
      user_name: 'alice',
      email: 'a@b.c',
      preferences: {
        wework_project_work_preferences: {
          'project:7': {
            executionMode: 'git_worktree',
            worktreeBranch: 'legacy/shared',
          },
          'project:7:workspace:22': {
            executionMode: 'git_worktree',
            worktreeBranch: 'feature/alpha',
          },
          'project:7:workspace:23': {
            executionMode: 'current_workspace',
            worktreeBranch: 'feature/beta',
          },
        },
      },
    }
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbenchForUser(<ProjectWorkPreferenceProbe />, user, services)

    await userEvent.click(await screen.findByText('select project 7 workspace 22'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('git_worktree')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/alpha')

    await userEvent.click(screen.getByText('select project 7 workspace 23'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('current_workspace')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/beta')

    await userEvent.click(screen.getByText('select project 7 workspace 22'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('git_worktree')
    )
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/alpha')
  })

  test('serializes preference saves so an old workspace response cannot overwrite a new one', async () => {
    const firstSave = deferred<unknown>()
    const updateCurrentUser = vi
      .fn()
      .mockImplementationOnce(() => firstSave.promise)
      .mockResolvedValue({})
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, key: 'project:7', name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [],
                },
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    })

    renderWorkbench(<ProjectWorkPreferenceProbe />, services)

    await userEvent.click(await screen.findByText('select project 7 workspace 22'))
    await userEvent.click(screen.getByText('use worktree'))
    await waitFor(() => expect(updateCurrentUser).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByText('select project 7 workspace 23'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('current_workspace')
    )
    await userEvent.click(screen.getByText('select beta'))
    expect(updateCurrentUser).toHaveBeenCalledTimes(1)

    firstSave.resolve({})

    await waitFor(() => expect(updateCurrentUser).toHaveBeenCalledTimes(2))
    expect(updateCurrentUser).toHaveBeenLastCalledWith({
      preferences: {
        wework_project_work_preferences: expect.objectContaining({
          'project:7:workspace:22': {
            executionMode: 'git_worktree',
            worktreeBranch: null,
          },
          'project:7:workspace:23': {
            executionMode: 'current_workspace',
            worktreeBranch: 'feature/beta',
          },
        }),
      },
    })
    expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('current_workspace')
    expect(screen.getByTestId('project-worktree-branch')).toHaveTextContent('feature/beta')
  })

  test('localizes a failed launch mode preference save in English', async () => {
    await i18n.changeLanguage('en')
    const updateCurrentUser = vi.fn().mockRejectedValue(new Error('save failed'))
    const services = createWorkbenchServices({
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    })

    renderWorkbench(<ProjectWorkPreferenceProbe />, services)

    await userEvent.click(await screen.findByText('select project 7 workspace 22'))
    await userEvent.click(screen.getByText('use worktree'))

    await waitFor(() =>
      expect(screen.getByTestId('project-work-preference-error')).toHaveTextContent(
        'Failed to save launch mode'
      )
    )
  })

  test('localizes a failed Worktree branch preference save in Chinese', async () => {
    const updateCurrentUser = vi.fn().mockRejectedValue(new Error('save failed'))
    const services = createWorkbenchServices({
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    })

    renderWorkbench(<ProjectWorkPreferenceProbe />, services)

    await userEvent.click(await screen.findByText('select project 7 workspace 22'))
    await userEvent.click(screen.getByText('select alpha'))

    await waitFor(() =>
      expect(screen.getByTestId('project-work-preference-error')).toHaveTextContent(
        '启动分支保存失败'
      )
    )
  })

  test.each([false, true])(
    'switches providers in the original conversation without rewriting its draft (cloud owner: %s)',
    async connected => {
      const models: UnifiedModel[] = [
        {
          name: 'gpt-5.6-sol',
          type: 'runtime',
          provider: 'local',
          config: {
            weworkModelKind: 'codex-official',
            codexAuthConfigured: true,
            ui: { family: 'codex-official' },
          },
        },
        {
          name: 'local-model:mimo',
          type: 'runtime',
          provider: 'local',
          config: {
            weworkModelKind: 'codex-provider',
            codexProviderId: 'wecode-openai',
            ui: { family: 'codex-provider' },
          },
        },
      ]
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    id: 22,
                    projectId: 7,
                    deviceId: 'device-1',
                    deviceName: 'Project Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [
                      {
                        taskId: 'runtime-a',
                        workspacePath: '/workspace/project-alpha',
                        title: 'Runtime A',
                        runtime: 'codex',
                        modelSelection: {
                          modelName: 'gpt-5.6-sol',
                          modelType: 'runtime',
                          options: {},
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            totalTasks: 1,
          })
        ),
      })
      const services = createWorkbenchServices({
        modelApi: {
          listModels: vi.fn().mockResolvedValue({ data: models }),
        },
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      } as Partial<WorkbenchServices>)

      renderWorkbench(
        <RuntimeModelSelectionProbe />,
        services,
        connected
          ? {
              user: { id: 9001, user_name: 'cloud-owner', email: 'cloud@example.com' },
              isConnected: true,
              serviceKey: 'cloud-owner',
            }
          : {}
      )

      await userEvent.click(await screen.findByText('open runtime a'))
      await waitFor(() => {
        expect(screen.getByTestId('runtime-model-task')).toHaveTextContent('runtime-a')
        expect(screen.getByTestId('active-model')).toHaveTextContent('gpt-5.6-sol')
      })

      await userEvent.click(screen.getByText('set runtime draft'))
      await userEvent.click(screen.getByText('switch to mimo with options'))

      await waitFor(() => {
        expect(screen.getByTestId('runtime-model-task')).toHaveTextContent('runtime-a')
        expect(screen.getByTestId('selected-model')).toHaveTextContent('local-model:mimo')
        expect(screen.getByTestId('selected-reasoning')).toHaveTextContent('high')
        expect(screen.getByTestId('runtime-model-draft')).not.toHaveTextContent('[$Runtime A]')
        expect(screen.getByTestId('runtime-model-draft')).toHaveTextContent('继续排查失败原因')
      })
    }
  )

  test('republishes the context when a background task model option changes', async () => {
    const models: UnifiedModel[] = [
      {
        name: 'gpt-5.6-sol',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-official',
          codexAuthConfigured: true,
          ui: { family: 'codex-official' },
        },
      },
    ]
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      modelSelection: {
                        modelName: 'gpt-5.6-sol',
                        modelType: 'runtime',
                        options: {},
                      },
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<BackgroundTaskModeProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('background-task-selected-mode')).toHaveTextContent('default')
    )
    await userEvent.click(screen.getByTestId('set-background-task-mode'))
    await waitFor(() =>
      expect(screen.getByTestId('background-task-selected-mode')).toHaveTextContent('read-only')
    )
  })

  test('persists blank new chat model selection as the next default', async () => {
    const models: UnifiedModel[] = [
      {
        name: 'gpt-5.5',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-provider',
          ui: { family: 'codex-provider', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
      {
        name: 'local-model:mimo',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'model-interface',
          ui: { family: 'model-interface', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
    ]
    const updateCurrentUser = vi.fn().mockResolvedValue({})
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<RuntimeModelSelectionProbe />, services)

    await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent('gpt-5.5'))
    await userEvent.click(screen.getByText('select mimo'))

    await waitFor(() =>
      expect(updateCurrentUser).toHaveBeenCalledWith({
        preferences: expect.objectContaining({
          wework_new_chat_model_selection: expect.objectContaining({
            modelName: 'local-model:mimo',
            modelType: 'runtime',
          }),
        }),
      })
    )
  })

  test('restores and writes project selection for the current backend and cloud owner', async () => {
    const firstBackend = 'https://first.example/api'
    const secondBackend = 'https://second.example/api'
    const firstOwner = JSON.stringify([firstBackend, 7])
    const secondOwner = JSON.stringify([secondBackend, 7])
    const localOwner = JSON.stringify(['', LOCAL_USER.id])
    writeLastProjectId(firstOwner, 7)
    writeLastProjectId(secondOwner, null)
    writeLastProjectId(localOwner, null)
    const services = createWorkbenchServices()
    const tree = (apiBaseUrl: string) => (
      <CloudConnectionContext.Provider
        value={{
          ...DISCONNECTED_STATE,
          status: 'connected',
          user: { id: 7, user_name: 'cloud-owner', email: 'cloud@example.com' },
          apiBaseUrl,
          isConnected: true,
          serviceKey: apiBaseUrl,
          connectWithAuthorization: vi.fn(),
          refreshUser: vi.fn(),
          disconnect: vi.fn(),
        }}
      >
        <WorkbenchProvider taskRouteActive user={LOCAL_USER} services={services}>
          <WorkbenchProbeSessionProvider>
            <ProjectSendProbe />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
      </CloudConnectionContext.Provider>
    )
    const view = render(tree(firstBackend))
    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    )
    view.rerender(tree(secondBackend))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-project-order')).toHaveTextContent('Wegent')
    )
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('none')
    await userEvent.click(screen.getByText('select project'))
    expect(readLastProjectId(secondOwner)).toBe(7)
    await userEvent.click(screen.getByText('start standalone chat'))
    expect(readLastProjectId(secondOwner)).toBeNull()
    expect(readLastProjectId(firstOwner)).toBe(7)
    expect(readLastProjectId(localOwner)).toBeNull()
    view.rerender(tree(firstBackend))
    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    )
  })

  test('keeps the connected owner and selected model throughout navigation refresh', async () => {
    const models: UnifiedModel[] = [
      {
        name: 'gpt-5.5',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-provider',
          ui: { family: 'codex-provider', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
      {
        name: 'local-model:mimo',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'model-interface',
          ui: { family: 'model-interface', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
    ]
    const cloudUser: User = {
      id: 7,
      user_name: 'cloud-owner',
      email: 'cloud@example.com',
      preferences: {
        wework_new_chat_model_selection: { modelName: 'gpt-5.5', modelType: 'runtime' },
      },
    }
    const services = createWorkbenchServices({
      modelApi: { listModels: vi.fn().mockResolvedValue({ data: models }) },
      userApi: {
        updateCurrentUser: vi
          .fn()
          .mockImplementation(async ({ preferences }: { preferences: User['preferences'] }) => ({
            ...cloudUser,
            preferences,
          })),
      } as unknown as WorkbenchServices['userApi'],
    })
    const observedOwnerIds: number[] = []
    let refreshWorkLists!: ReturnType<typeof useWorkbench>['refreshWorkLists']
    function OwnerProbe() {
      const workbench = useWorkbench()
      useLayoutEffect(() => {
        refreshWorkLists = workbench.refreshWorkLists
        if (workbench.state.user) observedOwnerIds.push(workbench.state.user.id)
      })
      return <RuntimeModelSelectionProbe />
    }
    const connection: CloudConnectionContextValue = {
      ...DISCONNECTED_STATE,
      user: cloudUser,
      isConnected: true,
      serviceKey: 'connected-owner-7',
      apiBaseUrl: 'https://cloud.example.com/api',
      connectWithAuthorization: vi.fn(),
      refreshUser: vi.fn(),
      disconnect: vi.fn(),
    }
    render(
      <CloudConnectionContext.Provider value={connection}>
        <WorkbenchProvider taskRouteActive user={LOCAL_USER} services={services}>
          <WorkbenchProbeSessionProvider>
            <OwnerProbe />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
      </CloudConnectionContext.Provider>
    )
    await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent('gpt-5.5'))
    await userEvent.click(screen.getByText('select mimo'))
    await waitFor(() =>
      expect(screen.getByTestId('selected-model')).toHaveTextContent('local-model:mimo')
    )
    expect(observedOwnerIds).not.toContain(LOCAL_USER.id)
    observedOwnerIds.length = 0
    await act(async () => refreshWorkLists())
    expect(observedOwnerIds.length).toBeGreaterThan(0)
    expect(observedOwnerIds).not.toContain(LOCAL_USER.id)
    expect(screen.getByTestId('selected-model')).toHaveTextContent('local-model:mimo')
  })

  test('serializes blank new chat model selection saves', async () => {
    const models: UnifiedModel[] = [
      {
        name: 'gpt-5.5',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-provider',
          ui: { family: 'codex-provider', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
      {
        name: 'local-model:mimo',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'model-interface',
          ui: { family: 'model-interface', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
    ]
    const firstSave = deferred<unknown>()
    const updateCurrentUser = vi
      .fn()
      .mockImplementationOnce(() => firstSave.promise)
      .mockResolvedValue({})
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<RuntimeModelSelectionProbe />, services)

    await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent('gpt-5.5'))
    await userEvent.click(screen.getByText('select mimo'))
    await waitFor(() => expect(updateCurrentUser).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByText('select gpt'))
    expect(updateCurrentUser).toHaveBeenCalledTimes(1)

    firstSave.resolve({})

    await waitFor(() => expect(updateCurrentUser).toHaveBeenCalledTimes(2))
    expect(updateCurrentUser).toHaveBeenLastCalledWith({
      preferences: {
        wework_new_chat_model_selection: expect.objectContaining({
          modelName: 'gpt-5.5',
          modelType: 'runtime',
        }),
      },
    })
  })

  test('does not replace an unavailable runtime task model with the new-chat default', async () => {
    const deepseekModel: UnifiedModel = {
      name: 'deepseek-v4-flash-responses(公网)',
      type: 'public',
      provider: 'cloud',
      runtime: { family: 'openai.openai-responses' },
    }
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      modelSelection: {
                        modelName: 'gpt-5.6-sol',
                        modelType: 'runtime',
                      },
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: [deepseekModel] }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('background-runtime-task-model')).toHaveTextContent('gpt-5.6-sol')
    )
    await userEvent.click(await screen.findByText('open project runtime task'))

    await waitFor(() =>
      expect(screen.getByTestId('project-selected-model')).toHaveTextContent('none')
    )
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() =>
      expect(screen.getByTestId('pane-session-error')).toHaveTextContent('请选择 Wework 模型')
    )
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('shows the unavailable Codex entry for an existing task whose local model is missing', async () => {
    const unavailableModel: UnifiedModel = {
      name: 'codex-official-unavailable',
      type: 'runtime',
      displayName: 'CodeX 模型不可用',
      provider: 'local',
      compatibilityDisabled: true,
      compatibilityDisabledReason: 'unavailable',
      config: {
        weworkModelKind: 'codex-official',
        unavailableReason: 'Codex model list is unavailable',
      },
    }
    const cloudModel: UnifiedModel = {
      name: 'deepseek-v4-flash-responses(公网)',
      type: 'public',
      provider: 'cloud',
      runtime: { family: 'openai.openai-responses' },
    }
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      modelSelection: {
                        modelName: 'gpt-5.6-sol',
                        modelType: 'runtime',
                      },
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: [unavailableModel, cloudModel] }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<RuntimeModelSelectionProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))

    await waitFor(() =>
      expect(screen.getByTestId('active-model')).toHaveTextContent('codex-official-unavailable')
    )
    expect(screen.getByTestId('selected-model')).toBeEmptyDOMElement()
  })

  test('blocks interrupt-and-send when the runtime task model is unavailable', async () => {
    const deepseekModel: UnifiedModel = {
      name: 'deepseek-v4-flash-responses(公网)',
      type: 'public',
      provider: 'cloud',
      runtime: { family: 'openai.openai-responses' },
    }
    const interruptAndSendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                      modelSelection: {
                        modelName: 'gpt-5.6-sol',
                        modelType: 'runtime',
                      },
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [],
      }),
      interruptAndSendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: [deepseekModel] }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() => expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('busy'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    await userEvent.click(screen.getByTestId('queued-interrupt-and-send-first'))

    await waitFor(() =>
      expect(screen.getByTestId('pane-session-error')).toHaveTextContent('请选择 Wework 模型')
    )
    expect(interruptAndSendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('creates a runtime task scoped to the selected project space', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'claude_code',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send with project space'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        message: '修复 CI',
        cloudProjectId: '841738010351776815',
      })
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty(
      'deviceWorkspaceId'
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty('task_id')
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
    )
    // The optimistic user message stays in place while the empty new-task
    // transcript loads.
    expect(screen.getByTestId('message-roles')).toHaveTextContent('user:修复 CI')
    expect(runtimeWorkApi.getRuntimeTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        workspacePath: undefined,
        taskId: request.taskId,
        runtime: 'claude_code',
        limit: 5,
        runtimeHandle: {
          cloudProjectId: '841738010351776815',
        },
      }),
      { signal: expect.any(AbortSignal) }
    )
    expect(parseRuntimeTaskRoute(window.location.pathname, window.location.search)).toEqual({
      deviceId: 'device-1',
      taskId: request.taskId,
    })
  })

  test('creates an embedded project task in its locally selected workspace', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('send with explicit project workspace'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 23,
        message: '修复 CI',
        clientUserMessageId: 'board-user-message-1',
      })
    )
    expect(
      getRuntimeConversationMessages({
        deviceId: 'device-1',
        taskId: request.taskId,
      }).map(message => `${message.role}:${message.content}`)
    ).toEqual(['user:修复 CI'])
  })

  test('keeps sidebar chats out of new worktrees when worktree mode is selected', async () => {
    const prepareWorktree = vi.fn()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      prepareWorktree,
    })
    const user: User = {
      id: 1,
      user_name: 'alice',
      email: 'a@b.c',
      preferences: {
        wework_project_work_preferences: {
          'project:7': {
            executionMode: 'git_worktree',
            worktreeBranch: 'feature/sidebar',
          },
        },
      },
    }
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbenchForUser(<ProjectSendProbe />, user, services)

    await userEvent.click(await screen.findByText('select project'))
    await waitFor(() =>
      expect(screen.getByTestId('project-execution-mode')).toHaveTextContent('git_worktree')
    )
    await userEvent.click(screen.getByText('send project sidebar chat'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 22,
        message: '项目空间边栏聊天',
      })
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0].execution).toBeUndefined()
    await userEvent.click(screen.getByText('send temporary side chat'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(2))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[1][0]
    expect(request).toEqual(
      expect.objectContaining({
        deviceId: 'device-1',
        workspacePath: '/workspace/worktrees/main-thread',
        message: '临时侧边对话',
        ephemeral: true,
        sideSource: expect.objectContaining({
          deviceId: 'device-1',
          taskId: 'main-thread-task',
          threadId: 'main-thread',
          workspacePath: '/workspace/worktrees/main-thread',
        }),
      })
    )
    expect(request.execution).toBeUndefined()
    expect(prepareWorktree).not.toHaveBeenCalled()
  })

  test('validates a managed workspace with the explicitly selected embedded project', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getWorktreeCapabilities: vi.fn().mockResolvedValue({
        success: true,
        deviceId: 'device-1',
        runtimeWorktrees: {
          version: 1,
          managed: true,
          deferredPrepare: true,
          snapshots: true,
          restore: true,
          preflight: true,
          persistentStorageVerified: true,
        },
      }),
      preflightWorktree: vi.fn().mockResolvedValue({
        success: true,
        deviceId: 'device-1',
        supported: true,
        sourcePath: '/workspace/project-alpha',
        sourceExists: true,
        sourceDirectory: true,
        gitRepository: true,
        gitCommonDirValid: true,
        gitCommonDirWritable: true,
        writable: true,
        repoRoot: '/workspace/project-alpha',
        repoRootFingerprint: 'repo-fingerprint',
        resolvedWorktreeRoot: '/workspace/worktrees',
      }),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: `/workspace/worktrees/${request.taskId}`,
        runtime: 'codex',
      })),
    })
    const services = createWorkbenchServices({
      projectApi: {
        listProjects: vi.fn().mockResolvedValue({ items: [] }),
      } as Partial<WorkbenchServices['projectApi']> as WorkbenchServices['projectApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('send worktree with explicit project'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.preflightWorktree).toHaveBeenCalledWith({
      deviceId: 'device-1',
      sourcePath: '/workspace/project-alpha',
      ref: 'main',
    })
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 22,
        execution: {
          workspace: { source: 'git_worktree', branch: 'main' },
        },
      })
    )
  })

  test('reuses a predecessor workspace without creating another worktree', async () => {
    const prepareWorktree = vi.fn()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      prepareWorktree,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('send with inherited workspace'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    expect(request.workspaceSourceTask).toEqual({
      deviceId: 'device-1',
      taskId: 'predecessor-task',
      workspacePath: '/workspace/worktrees/predecessor',
    })
    expect(request.execution).toBeUndefined()
    expect(prepareWorktree).not.toHaveBeenCalled()
  })

  test('does not dispatch an embedded Runtime task before its context is prepared', async () => {
    const preparation = deferred<void>()
    const prepareRuntimeTask = vi.fn(() => preparation.promise)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe prepareRuntimeTask={prepareRuntimeTask} />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('send with explicit project workspace'))

    await waitFor(() => expect(prepareRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).not.toHaveBeenCalled()

    preparation.resolve()
    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
  })

  test('does not dispatch an embedded Runtime task when context preparation fails', async () => {
    const prepareRuntimeTask = vi.fn(async () => {
      throw new Error('binding failed')
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe prepareRuntimeTask={prepareRuntimeTask} />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('send with explicit project workspace'))

    await waitFor(() => expect(prepareRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).not.toHaveBeenCalled()
  })

  test('rolls back a prepared context when the executor rejects task creation', async () => {
    const rollback = vi.fn(async () => undefined)
    const prepareRuntimeTask = vi.fn(async () => rollback)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 23,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-beta',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: false,
        deviceId: request.deviceId,
        taskId: request.taskId,
        error: 'executor rejected task',
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe prepareRuntimeTask={prepareRuntimeTask} />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('send with explicit project workspace'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rollback).toHaveBeenCalledTimes(1))
  })

  test('restores and records the active project from Codex global state metadata', async () => {
    const activateRuntimeProject = vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        qualifyLocalRuntimeWork(
          createRuntimeWork({
            projects: [
              {
                project: { key: '/workspace/project-alpha', id: 7, name: 'Wegent', active: true },
                deviceWorkspaces: [
                  {
                    id: 22,
                    projectId: 7,
                    deviceId: 'device-1',
                    deviceName: 'Local Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
              },
            ],
            totalTasks: 0,
          }),
          { deviceId: 'device-1', runtimeInstanceId: 'local-runtime', provenance: 'local-ipc' }
        )
      ),
      activateRuntimeProject,
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: vi.fn().mockResolvedValue({
        deviceId: 'device-1',
        runtimeInstanceId: 'local-runtime',
        provenance: 'local-ipc',
      }),
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    )
    await waitFor(() =>
      expect(activateRuntimeProject).toHaveBeenCalledWith(
        {
          deviceId: 'device-1',
          projectKey: '/workspace/project-alpha',
          workspacePath: '/workspace/project-alpha',
        },
        {
          localSidebarIdentity: {
            deviceId: 'device-1',
            runtimeInstanceId: 'local-runtime',
            provenance: 'local-ipc',
          },
        }
      )
    )
  })

  test('does not rewrite Codex project state when opening an existing task', async () => {
    const activateRuntimeProject = vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'device-1',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      activateRuntimeProject,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('open project runtime task'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    expect(activateRuntimeProject).not.toHaveBeenCalled()
  })

  test('restores the last used project before starting a new task', async () => {
    writeLastProjectId(JSON.stringify(['', 1]), 7)
    renderWorkbench(<ProjectSendProbe />)

    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    )

    await userEvent.click(screen.getByText('start new chat'))

    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
  })

  test('waits for local work readiness before consuming project restoration after a cloud refresh', async () => {
    writeLastProjectId(JSON.stringify(['', 1]), 7)
    const initialWork = deferred<RuntimeWorkListResponse>()
    const latestWork = deferred<RuntimeWorkListResponse>()
    const listRuntimeWork = vi
      .fn()
      .mockReturnValueOnce(initialWork.promise)
      .mockReturnValue(latestWork.promise)
    let onChanged: ChatStreamHandlers['onRuntimeWorkChanged']
    const cloudWork = vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
      cloudBackgroundApi: { listRuntimeWork: cloudWork },
      chatStream: {
        subscribe: (handlers: ChatStreamHandlers) => {
          if (handlers.onRuntimeWorkChanged) onChanged = handlers.onRuntimeWorkChanged
          return vi.fn()
        },
      } as WorkbenchServices['chatStream'],
    })
    renderWorkbench(<ProjectSendProbe />, services)
    await waitFor(() => expect(onChanged).toBeDefined())
    act(() => onChanged?.({ taskId: 'runtime-a', deviceId: 'device-1' }))
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(2))
    await act(async () => initialWork.resolve(createRuntimeWork()))
    await waitFor(() => expect(cloudWork).toHaveBeenCalledOnce())
    act(() => onChanged?.({ taskId: 'runtime-a', deviceId: 'device-1' }))
    expect(listRuntimeWork).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('current-project-name')).not.toHaveTextContent('Wegent')
    await act(async () => latestWork.resolve(createRuntimeWork()))
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(3))

    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    )
  })

  test('starts a new task in the project of the last opened task', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-project-order')).toHaveTextContent('Wegent')
    )
    await userEvent.click(screen.getByText('open project runtime task'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
      'device-1:runtime-a'
    )

    await userEvent.click(screen.getByText('start new chat'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
  })

  test.each(['regular', 'local troubleshooting'])(
    'opens a %s chat in the destination task tab',
    async mode => {
      let activeTabId = 'task'
      const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
      const taskServices = createWorkbenchServices()
      const pluginServices = createWorkbenchServices()
      render(
        <WorkspaceTabActivityContext.Provider value={tabId => tabId === activeTabId}>
          <section data-testid="destination-task-tab">
            <WorkbenchProvider
              taskRouteActive
              user={user}
              services={taskServices}
              workspaceTabId="task"
            >
              <WorkbenchProbeSessionProvider>
                <ProjectSendProbe />
              </WorkbenchProbeSessionProvider>
            </WorkbenchProvider>
          </section>
          <section data-testid="source-plugin-tab">
            <WorkbenchProvider
              taskRouteActive
              user={user}
              services={pluginServices}
              workspaceTabId="plugins"
            >
              <WorkbenchProbeSessionProvider>
                <ProjectSendProbe />
              </WorkbenchProbeSessionProvider>
            </WorkbenchProvider>
          </section>
        </WorkspaceTabActivityContext.Provider>
      )
      const taskTab = within(screen.getByTestId('destination-task-tab'))
      const pluginTab = within(screen.getByTestId('source-plugin-tab'))
      await userEvent.click(await taskTab.findByText('open project runtime task'))
      expect(taskTab.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
      activeTabId = 'plugins'
      const selectDestination = () => {
        activeTabId = 'task'
      }
      window.addEventListener(WORKSPACE_NAVIGATION_EVENT, selectDestination)
      try {
        if (mode === 'local troubleshooting') {
          const initialInput = 'Troubleshoot this desktop problem'
          act(() => {
            navigateTo('/')
            requestWorkbenchNewChat({ initialInput, localDeviceId: 'device-1' })
          })
          expect(taskTab.getByTestId('current-project-name')).toHaveTextContent('none')
          expect(taskTab.getByTestId('standalone-device-id')).toHaveTextContent('device-1')
          expect(taskTab.getByTestId('composer-input')).toHaveTextContent(initialInput)
          expect(pluginTab.getByTestId('composer-input')).toBeEmptyDOMElement()
        } else {
          await userEvent.click(pluginTab.getByText('start new chat'))
          expect(taskTab.getByTestId('current-project-name')).toHaveTextContent('Wegent')
        }
        expect(taskTab.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
      } finally {
        window.removeEventListener(WORKSPACE_NAVIGATION_EVENT, selectDestination)
      }
    }
  )

  test('keeps a standalone new task unassigned when starting another new task', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-project-order')).toHaveTextContent('Wegent')
    )
    await userEvent.click(screen.getByText('select project'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')

    await userEvent.click(screen.getByText('start standalone chat'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('none')
    expect(readLastProjectId(JSON.stringify(['', 1]))).toBeNull()

    await userEvent.click(screen.getByText('start new chat'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('none')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
  })

  test('does not navigate away from the board when a background task starts', async () => {
    const createResponse = deferred<RuntimeTaskCreateResponse>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(() => createResponse.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    const taskTab = {
      id: 'task-tab',
      kind: 'task' as const,
      title: '任务',
      contentRoute: '/',
      fixed: false,
    }
    const boardTab = {
      id: 'board-tab',
      kind: 'board' as const,
      title: '项目空间',
      contentRoute: '/todo',
      fixed: false,
    }
    let workspaceTabs: WorkspaceTabsContextValue = {
      tabs: [taskTab, boardTab],
      activeTabId: taskTab.id,
      activeTab: taskTab,
      openTab: vi.fn(),
      selectTab: vi.fn(),
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      restoreClosedTab: vi.fn(),
      moveTab: vi.fn(),
      updateTab: vi.fn(),
      updateActiveTab: vi.fn(),
    }
    const view = render(
      <WorkspaceTabActivityContext.Provider value={tabId => workspaceTabs.activeTabId === tabId}>
        <WorkspaceTabsContext.Provider value={workspaceTabs}>
          <WorkbenchProvider
            taskRouteActive
            user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
            services={services}
            workspaceTabId={taskTab.id}
          >
            <WorkbenchProbeSessionProvider>
              <ProjectSendProbe />
            </WorkbenchProbeSessionProvider>
          </WorkbenchProvider>
        </WorkspaceTabsContext.Provider>
      </WorkspaceTabActivityContext.Provider>
    )

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))
    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const optimisticRequest = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]

    workspaceTabs = {
      ...workspaceTabs,
      activeTabId: boardTab.id,
      activeTab: boardTab,
    }
    window.history.pushState({}, '', '/todo')
    window.dispatchEvent(new PopStateEvent('popstate'))
    view.rerender(
      <WorkspaceTabActivityContext.Provider value={tabId => workspaceTabs.activeTabId === tabId}>
        <WorkspaceTabsContext.Provider value={workspaceTabs}>
          <WorkbenchProvider
            taskRouteActive
            user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
            services={services}
            workspaceTabId={taskTab.id}
          >
            <WorkbenchProbeSessionProvider>
              <ProjectSendProbe />
            </WorkbenchProbeSessionProvider>
          </WorkbenchProvider>
        </WorkspaceTabsContext.Provider>
      </WorkspaceTabActivityContext.Provider>
    )

    await act(async () => {
      createResponse.resolve({
        accepted: true,
        deviceId: 'device-1',
        taskId: 'runtime-started',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
      })
      await createResponse.promise
    })

    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
      'device-1:runtime-started'
    )
    expect(optimisticRequest.taskId).not.toBe('runtime-started')
    expect(window.location.pathname).toBe('/todo')
  })

  test('keeps a newly created task running across a stale accepted-task refresh', async () => {
    let createdTaskId = ''
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const listRuntimeWork = vi.fn().mockImplementation(() => {
      if (!createdTaskId) return Promise.resolve(initialRuntimeWork)
      return Promise.resolve(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: createdTaskId,
                      workspacePath: '/workspace/project-alpha',
                      title: '修复 CI',
                      runtime: 'codex',
                      status: 'active',
                      running: false,
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          totalTasks: 1,
        })
      )
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
      createRuntimeTask: vi.fn(async request => {
        createdTaskId = request.taskId
        return {
          accepted: true,
          deviceId: 'device-1',
          taskId: request.taskId,
          workspacePath: '/workspace/project-alpha',
          runtime: 'codex',
        }
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(listRuntimeWork.mock.calls.length).toBeGreaterThan(1))
    expect(screen.getByTestId('current-created-runtime-task-running')).toHaveTextContent('running')
  })

  test('keeps a failed runtime task record when project task creation is rejected', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: false,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
        error: 'executor-not-found:device-1',
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'claude_code',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
    )
    expect(screen.getByTestId('runtime-task-titles')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('runtime-task-statuses')).toHaveTextContent('failed')
    expect(screen.getByTestId('runtime-task-errors')).toHaveTextContent(
      i18n.t('operation_errors.device_missing')
    )
    expect(screen.getByTestId('pane-session-error')).toHaveTextContent(
      i18n.t('operation_errors.device_missing')
    )

    await userEvent.click(screen.getByText('start new chat'))

    expect(screen.getByTestId('pane-session-error')).toHaveTextContent('')
  })

  test('archives a failed optimistic runtime task locally and keeps it hidden after refresh', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: false,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
        error: 'executor-not-found:device-1',
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-statuses')).toHaveTextContent('failed')
    )

    await userEvent.click(screen.getByText('archive current runtime task'))

    await waitFor(() => expect(screen.getByTestId('runtime-task-titles')).toBeEmptyDOMElement())
    expect(runtimeWorkApi.archiveConversation).not.toHaveBeenCalled()

    await userEvent.click(screen.getByText('refresh work lists'))

    await waitFor(() => expect(screen.getByTestId('runtime-task-titles')).toBeEmptyDOMElement())
  })

  test('keeps new runtime task model selection for context usage window resolution', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const models: UnifiedModel[] = [
      {
        name: 'local-model:mimo',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'model-interface',
          model_context_window: 1_000_000,
          max_output_tokens: 384_000,
          ui: { family: 'model-interface', controls: ['collaborationMode'] },
        },
        runtime: { family: 'openai.openai-responses' },
      },
    ]
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Local Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
        runtimeHandle: {
          threadId: 'ready-thread',
        },
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('runtime-task-model-selection')).toHaveTextContent(
        'local-model:mimo:runtime:'
      )
    )
    expect(screen.getByTestId('current-runtime-handle-model-selection')).toHaveTextContent(
      'local-model:mimo'
    )
    await waitFor(() => expect(streamHandlers.onChatDone).toBeDefined())

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: request.taskId,
        subtaskId: '102',
        result: {
          value: 'done',
          contextUsage: {
            total: {
              totalTokens: 43_300,
              inputTokens: 43_000,
              cachedInputTokens: 0,
              outputTokens: 300,
              reasoningOutputTokens: 0,
            },
            last: {
              totalTokens: 43_300,
              inputTokens: 43_000,
              cachedInputTokens: 0,
              outputTokens: 300,
              reasoningOutputTokens: 0,
            },
            modelContextWindow: 996_147,
          },
        },
        deviceId: 'device-1',
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-context-window')).toHaveTextContent('616000')
    )
  })

  test('creates a goal-first runtime task for a new project message', async () => {
    const createRuntimeTask =
      deferred<
        Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
      >()
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 11,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn().mockReturnValue(createRuntimeTask.promise),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set goal'))
    expect(screen.getByTestId('goal-draft-active')).toHaveTextContent('active')
    await userEvent.click(screen.getByText('set input'))

    expect(screen.getByTestId('goal-objective')).toHaveTextContent('none')

    await userEvent.click(screen.getByText('send goal with project space'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        clientUserMessageId: expect.stringMatching(/^runtime-local-pane-/),
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('goal-draft-active')).toHaveTextContent('inactive')
    )
    expect(screen.getByTestId('goal-objective')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('message-goal-flags')).toHaveTextContent('goal:修复 CI')
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 11,
        deviceId: 'device-1',
        message: '修复 CI',
        cloudProjectId: '841738010351776815',
        origin: {
          type: 'board_task',
          cloudProjectId: '841738010351776815',
          loopItemId: 'ISSUE-1',
          projectStore: 'backend',
        },
        initialGoal: {
          objective: '修复 CI',
          status: 'active',
          tokenBudget: null,
        },
      })
    )
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: request.taskId,
        subtaskId: 'goal-turn',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: request.taskId,
        subtaskId: 'goal-turn',
        deviceId: 'device-1',
        result: { value: 'initial turn settled before goal lookup' },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('current-created-runtime-task-running')).toHaveTextContent(
        'running'
      )
    )
    expect(screen.getByTestId('pane-busy')).toHaveTextContent('busy')

    await act(async () => {
      createRuntimeTask.resolve({
        accepted: true,
        deviceId: 'device-1',
        taskId: request.taskId,
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
      })
      await createRuntimeTask.promise
    })
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
    )
    expect(screen.getByTestId('goal-objective')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('message-roles')).toHaveTextContent('user:修复 CI')
    expect(screen.getByTestId('message-goal-flags')).toHaveTextContent('goal:修复 CI')

    await userEvent.click(screen.getByText('start new chat'))

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    )
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('goal-objective')).toHaveTextContent('none')
  })

  test('starts and sends a multi-root local project chat from its primary root', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                id: 7,
                key: 'product',
                name: 'Product',
                source: 'local_project',
                roots: [
                  { kind: 'local', path: '/workspace/web/' },
                  { kind: 'local', path: '/workspace/web' },
                  { kind: 'local', path: '/workspace/api/' },
                ],
              },
              deviceWorkspaces: [
                {
                  id: 11,
                  deviceId: 'device-1',
                  deviceName: 'Local Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/web',
                  workspaceSource: 'local',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
                {
                  id: 12,
                  deviceId: 'device-1',
                  deviceName: 'Local Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/api',
                  workspaceSource: 'local',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-1',
        taskId: 'multi-root-task',
        workspacePath: '/workspace/web',
        runtime: 'codex',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('start new project chat'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        runtimeProjectKey: 'product',
        runtimeProjectName: 'Product',
        runtimeWorkspaceRoots: ['/workspace/web', '/workspace/api'],
      })
    )
    expect(screen.getByTestId('workbench-error')).toHaveTextContent('')
  })

  test('enters goal draft mode when setting a goal without input', async () => {
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    deviceId: 'device-1',
                    deviceName: 'Project Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
              },
            ],
            totalTasks: 0,
          })
        ),
      }) as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('enable plan mode'))
    expect(screen.getByTestId('project-collaboration-mode')).toHaveTextContent('plan')
    await userEvent.click(screen.getByText('set goal'))

    expect(screen.getByTestId('goal-draft-active')).toHaveTextContent('active')
    expect(screen.getByTestId('project-collaboration-mode')).toHaveTextContent('default')
    expect(screen.getByTestId('workbench-error')).toHaveTextContent('')
    expect(screen.getByTestId('goal-objective')).toHaveTextContent('none')
  })

  test.each([false, true])(
    'retains goal draft mode across pane remounts and isolates it by conversation (with input=%s)',
    async withInput => {
      const services = createWorkbenchServices({
        runtimeWorkApi: createRuntimeWorkApiMock() as WorkbenchServices['runtimeWorkApi'],
      })
      renderWorkbench(<ProjectSendProbe />, services)
      await userEvent.click(await screen.findByText('open project runtime task'))
      if (withInput) await userEvent.click(screen.getByText('set input'))
      await userEvent.click(screen.getByText('set goal'))
      expect(screen.getByTestId('goal-draft-active')).toHaveTextContent(/^active$/)

      await userEvent.click(screen.getByText('start new chat'))
      expect(screen.getByTestId('goal-draft-active')).toHaveTextContent('inactive')
      expect(screen.getByTestId('composer-input').textContent).toBe('')
      await userEvent.click(screen.getByText('open project runtime task'))
      expect(screen.getByTestId('goal-draft-active')).toHaveTextContent(/^active$/)
      expect(screen.getByTestId('composer-input').textContent).toBe(withInput ? '修复 CI' : '')

      await userEvent.click(screen.getByText('cancel goal draft'))
      await userEvent.click(screen.getByText('start new chat'))
      await userEvent.click(screen.getByText('open project runtime task'))
      expect(screen.getByTestId('goal-draft-active')).toHaveTextContent('inactive')
      expect(screen.getByTestId('composer-input').textContent).toBe(withInput ? '修复 CI' : '')
    }
  )

  test('reports a visible error when submitting an empty goal draft', async () => {
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    deviceId: 'device-1',
                    deviceName: 'Project Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
              },
            ],
            totalTasks: 0,
          })
        ),
      }) as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set goal'))
    await userEvent.click(screen.getByText('send'))

    expect(screen.getByTestId('pane-session-error')).toHaveTextContent('请输入目标内容')
    expect(screen.getByTestId('workbench-error')).toHaveTextContent('')
  })

  test('shows waiting status while creating a new runtime task from a fresh message', async () => {
    const createResponse = deferred<{
      accepted: boolean
      deviceId: string
      taskId: string
      workspacePath: string
      runtime: string
    }>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn().mockReturnValue(createResponse.promise),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('pane-busy')).toHaveTextContent('busy')
    expect(screen.getByTestId('pane-waiting')).toHaveTextContent('waiting')

    await act(async () => {
      createResponse.resolve({
        accepted: true,
        deviceId: 'device-1',
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
      })
      await createResponse.promise
    })
  })

  test('keeps default model options when creating a runtime task', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('enable plan mode'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        modelOptions: { collaborationMode: 'plan' },
      })
    )
  })

  test.each(['remote_project'])('uses %s AI settings for a new conversation', async source => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                id: 7,
                key: 'project-7',
                name: 'Wegent',
                source,
                ownerDeviceId: 'device-1',
                ownerProjectKey: 'project-7',
                stateDeviceId: source === 'remote_project' ? 'local-device' : 'device-1',
                ...(source === 'remote_project' ? { sidebarStateKey: 'remote-sidebar' } : {}),
                roots: [{ kind: 'local', path: '/workspace/project-alpha' }],
                aiSettings: {
                  instructions: 'Run focused project tests.',
                  modelSelection: {
                    modelName: 'project-model',
                    modelType: 'runtime',
                    options: { reasoning: 'medium' },
                  },
                  plugins: [
                    {
                      id: 'quality-gate@team-market',
                      pluginName: 'quality-gate',
                      marketplaceId: 'team-market',
                      displayName: 'Quality Gate',
                    },
                  ],
                },
              },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTranscriptRequest) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [],
      })),
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({
          data: [
            {
              name: 'project-model',
              type: 'runtime',
              provider: 'local',
              config: {
                weworkModelKind: 'codex-provider',
                ui: {
                  family: 'codex-provider',
                  reasoningEfforts: ['low', 'medium', 'high'],
                },
              },
            },
          ],
        }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    if (source === 'remote_project') {
      const remoteDevice = createDevice({
        device_id: 'device-1',
        device_type: 'cloud',
        status: 'online',
      })
      services.deviceApi.listDevices = vi.fn().mockResolvedValue([remoteDevice])
      services.cloudBackgroundApi = {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([remoteDevice]),
        listRuntimeWork: runtimeWorkApi.listRuntimeWork,
      }
    }
    renderWorkbench(<ProjectSendProbe />, services, { isConnected: source === 'remote_project' })

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'project-model',
        modelType: 'runtime',
        modelOptions: expect.objectContaining({ reasoning: 'medium' }),
        projectInstructions: 'Run focused project tests.',
        projectPlugins: [
          {
            id: 'quality-gate@team-market',
            pluginName: 'quality-gate',
            marketplaceId: 'team-market',
            displayName: 'Quality Gate',
          },
        ],
      })
    )
  })

  test.each([
    { deviceType: 'cloud', source: 'remote_project', ambiguousExclusion: false },
    { deviceType: 'remote', source: 'remote_project', ambiguousExclusion: false },
    { deviceType: 'cloud', source: 'legacy_root', ambiguousExclusion: false },
    { deviceType: 'remote', source: 'legacy_root', ambiguousExclusion: false },
    { deviceType: 'cloud', source: 'remote_project', ambiguousExclusion: true },
  ] as const)(
    'projects confirmed $deviceType $source owner alias defaults into the composer after each save outcome (ambiguous exclusion=$ambiguousExclusion)',
    async ({ deviceType, source, ambiguousExclusion }) => {
      const aiSettings = {
        modelSelection: { modelName: 'project-model', modelType: 'runtime' as const },
        quickPhrases: [
          {
            id: 'project-review',
            title: 'Review saved project',
            content: 'Review project constraints',
            mode: 'normal' as const,
          },
        ],
      }
      const initialWork = createRuntimeWork({
        projects: [
          {
            project: {
              id: 7,
              key: 'project-7',
              name: 'Wegent',
              source,
              ownerDeviceId: 'owner-id',
              ownerProjectKey: 'project-7',
              sidebarStateKey: source === 'remote_project' ? 'mirror-7' : undefined,
              stateDeviceId: source === 'remote_project' ? 'local-device' : 'owner-id',
              roots: [{ kind: 'local', path: '/workspace/project-alpha' }],
            },
            deviceWorkspaces: [
              {
                deviceId: 'owner-id',
                remoteHostId: 'owner-id',
                workspaceSource: 'remote',
                workspacePath: '/workspace/project-alpha',
                mapped: true,
                available: true,
                tasks: [
                  {
                    taskId: 'existing-task',
                    workspacePath: '/workspace/project-alpha',
                    title: 'Existing task',
                    runtime: 'codex',
                    modelSelection: { modelName: 'override-model', modelType: 'runtime' },
                  },
                ],
              },
            ],
          },
        ],
        totalTasks: 1,
      })
      if (ambiguousExclusion)
        initialWork.projects.push({
          project: {
            id: 8,
            key: 'removed-key',
            name: 'Removed project',
            source: 'remote_project',
            sidebarStateKey: 'removed-mirror',
            stateDeviceId: 'local-device',
            ownerDeviceId: 'removed-owner',
            ownerProjectKey: 'removed-key',
          },
          deviceWorkspaces: [
            {
              deviceId: 'removed-owner',
              remoteHostId: 'removed-alias',
              workspaceSource: 'remote',
              workspacePath: '/removed',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
        })
      let ownerWork = initialWork
      let mirroredWork = initialWork
      let saveOutcome: 'unconfirmed' | 'mirror-failure' | 'success' = 'unconfirmed'
      const runtimeWorkApi = createRuntimeWorkApiMock({
        removeRuntimeWorkspace: vi.fn(async () => {
          ownerWork = {
            ...ownerWork,
            projects: ownerWork.projects.filter(work => work.project.id !== 8),
          }
          mirroredWork = {
            ...mirroredWork,
            projects: mirroredWork.projects.filter(work => work.project.id !== 8),
          }
          return { accepted: true }
        }),
        listRuntimeWork: vi
          .fn()
          .mockImplementation(async (options?: { deviceId?: string }) =>
            options?.deviceId ? ownerWork : mirroredWork
          ),
        upsertLocalRuntimeProject: vi
          .fn()
          .mockImplementation(async (data: RuntimeLocalProjectUpsertRequest) => {
            if (saveOutcome === 'unconfirmed') return { ...data, accepted: true, aiSettings: null }
            ownerWork = {
              ...ownerWork,
              projects: ownerWork.projects.map(work => ({
                ...work,
                project: {
                  ...work.project,
                  name: data.name,
                  source: 'local_project',
                  sidebarStateKey: undefined,
                  stateDeviceId: 'owner-id',
                  aiSettings: data.aiSettings,
                  defaultProjectSpace: data.defaultProjectSpace,
                },
              })),
            }
            return { ...data, accepted: true }
          }),
        syncRuntimeRemoteProjects: vi.fn().mockImplementation(async () => {
          if (saveOutcome === 'mirror-failure') throw new Error('Mirror unavailable')
          mirroredWork = ownerWork
          return { accepted: true }
        }),
      })
      const owner = createDevice({
        device_id: 'owner-id',
        socket_device_id: 'owner-socket',
        runtime_instance_id: 'owner-runtime',
        device_type: deviceType,
        executor_version: '2.0.21',
        is_default: false,
      })
      const local = createDevice({
        id: 2,
        device_id: 'local-device',
        runtime_instance_id: 'local-runtime',
        device_type: 'local',
      })
      let devices = [
        local,
        owner,
        ...(ambiguousExclusion
          ? [
              createDevice({
                id: 3,
                device_id: 'removed-owner',
                socket_device_id: 'removed-alias',
                runtime_instance_id: 'removed-runtime',
                device_type: 'remote',
                is_default: false,
              }),
            ]
          : []),
      ]
      const models: UnifiedModel[] = ['global-model', 'project-model', 'override-model'].map(
        name => ({
          name,
          type: 'runtime',
          provider: 'local',
          config: { weworkModelKind: 'codex-provider', ui: { family: 'codex-provider' } },
        })
      )
      const services = createWorkbenchServices({
        getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
        deviceApi: {
          listDevices: vi.fn().mockImplementation(async () => devices),
        } as WorkbenchServices['deviceApi'],
        modelApi: { listModels: vi.fn().mockResolvedValue({ data: models }) },
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices: vi
            .fn()
            .mockImplementation(async () =>
              devices.filter(device => device.device_type !== 'local')
            ),
          listRuntimeWork: vi.fn().mockImplementation(async () => ownerWork),
        },
      })
      function SavedDefaultsComposerProbe() {
        const workbench = useWorkbench()
        const [result, setResult] = useState('idle')
        return (
          <>
            <span data-testid="saved-default-model">
              {workbench.projectChat.selectedModel?.name}
            </span>
            <span data-testid="saved-default-source">
              {
                workbench.state.runtimeWork?.projects.find(work => work.project.id === 7)?.project
                  .source
              }
            </span>
            <span data-testid="saved-default-result">{result}</span>
            <span data-testid="saved-default-project-ids">
              {workbench.state.runtimeWork?.projects
                .map(work => `${work.project.id}:${work.project.ownerProjectKey}`)
                .join('|')}
            </span>
            <button type="button" onClick={() => workbench.selectProjectWorkspace(7, null)}>
              select defaults project
            </button>
            <button
              type="button"
              onClick={() => {
                setResult('saving')
                void workbench
                  .updateLocalRuntimeProject({
                    deviceId: 'owner-socket',
                    projectKey: 'project-7',
                    name: 'Wegent',
                    roots: ['/workspace/project-alpha'],
                    aiSettings,
                    defaultProjectSpace: null,
                  })
                  .then(
                    () => setResult('saved'),
                    error => setResult(error.message)
                  )
              }}
            >
              save defaults
            </button>
            <button
              type="button"
              onClick={() =>
                void workbench.openRuntimeTask({
                  deviceId: 'owner-id',
                  taskId: 'existing-task',
                  workspacePath: '/workspace/project-alpha',
                })
              }
            >
              open existing defaults task
            </button>
            <button type="button" onClick={() => workbench.startNewProjectChat(7)}>
              new defaults conversation
            </button>
            <button
              type="button"
              onClick={() =>
                void workbench.removeProject(8).then(
                  () => setResult('removed'),
                  error => setResult(error.message)
                )
              }
            >
              remove defaults exclusion
            </button>
            <button
              type="button"
              onClick={() =>
                void workbench.refreshWorkLists().then(
                  () => setResult('refreshed'),
                  error => setResult(error.message)
                )
              }
            >
              refresh defaults devices
            </button>
            <ChatInput
              value=""
              onChange={() => {}}
              onSubmit={() => {}}
              disabled={false}
              variant="desktop"
              projectChat={workbench.projectChat}
              projectWork={{
                projects: workbench.state.projects,
                devices: workbench.state.devices,
                currentProject: workbench.state.currentProject,
                runtimeWork: workbench.state.runtimeWork,
                currentRuntimeTask: workbench.state.currentRuntimeTask,
                executionMode: workbench.projectExecutionMode,
                onSelectProject: workbench.selectProject,
                onSelectStandaloneDevice: workbench.selectStandaloneDevice,
                onExecutionModeChange: workbench.setProjectExecutionMode,
              }}
            />
          </>
        )
      }
      render(
        <WorkbenchProvider
          user={{
            id: 1,
            user_name: 'alice',
            email: 'a@b.c',
            preferences: {
              wework_new_chat_model_selection: { modelName: 'global-model', modelType: 'runtime' },
            },
          }}
          services={services}
          syncRemoteProjects={false}
        >
          <SavedDefaultsComposerProbe />
        </WorkbenchProvider>
      )
      if (ambiguousExclusion) {
        await waitFor(() =>
          expect(screen.getByTestId('saved-default-project-ids')).toHaveTextContent('8:removed-key')
        )
      }
      await userEvent.click(await screen.findByText('select defaults project'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-model')).toHaveTextContent('global-model')
      )
      await userEvent.click(screen.getByText('save defaults'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-result')).not.toHaveTextContent('saving')
      )
      expect(screen.getByTestId('saved-default-model')).toHaveTextContent('global-model')
      const openQuickPhrases = async () => {
        await userEvent.click(screen.getByTestId('quick-phrase-button'))
        const search = await screen.findByTestId('quick-phrase-search-input')
        await waitFor(() => expect(search).toHaveFocus())
      }
      const closeQuickPhrases = async () => {
        await userEvent.keyboard('{Escape}')
        await waitFor(() =>
          expect(screen.queryByTestId('quick-phrase-menu')).not.toBeInTheDocument()
        )
      }
      await openQuickPhrases()
      expect(
        screen.queryByTestId('project-quick-phrase-option-project-review')
      ).not.toBeInTheDocument()
      await closeQuickPhrases()
      expect(runtimeWorkApi.syncRuntimeRemoteProjects).not.toHaveBeenCalled()
      if (ambiguousExclusion) {
        expect(screen.getByTestId('saved-default-project-ids')).toHaveTextContent('8:removed-key')
        await userEvent.click(screen.getByText('remove defaults exclusion'))
        await waitFor(() =>
          expect(screen.getByTestId('saved-default-result')).toHaveTextContent('removed')
        )
        devices = [
          ...devices,
          createDevice({
            id: 4,
            device_id: 'conflicting-owner',
            socket_device_id: 'removed-alias',
            runtime_instance_id: 'conflicting-runtime',
            device_type: 'remote',
            is_default: false,
          }),
        ]
        await userEvent.click(screen.getByText('refresh defaults devices'))
        await waitFor(() =>
          expect(screen.getByTestId('saved-default-result')).toHaveTextContent('refreshed')
        )
      }
      saveOutcome = 'mirror-failure'
      await userEvent.click(screen.getByText('save defaults'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-result')).toHaveTextContent(
          ambiguousExclusion ? 'ambiguous-executor-identity:removed-alias' : 'Mirror unavailable'
        )
      )
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-model')).toHaveTextContent('project-model')
      )
      expect(screen.getByTestId('saved-default-source')).toHaveTextContent(
        source === 'legacy_root' ? 'local_project' : 'remote_project'
      )
      await openQuickPhrases()
      expect(
        await screen.findByTestId('project-quick-phrase-option-project-review')
      ).toHaveTextContent('Review saved project')
      await closeQuickPhrases()
      expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: 'owner-socket' })
      )
      if (ambiguousExclusion) {
        expect(runtimeWorkApi.syncRuntimeRemoteProjects).not.toHaveBeenCalled()
        expect(screen.getByTestId('saved-default-result')).toHaveTextContent(
          '项目设置已保存到所属设备，但侧边栏同步失败'
        )
        devices = devices.filter(device => device.device_id !== 'conflicting-owner')
        await userEvent.click(screen.getByText('refresh defaults devices'))
        await waitFor(() =>
          expect(screen.getByTestId('saved-default-result')).toHaveTextContent('refreshed')
        )
      } else
        expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenLastCalledWith(
          expect.objectContaining({
            projects: [expect.objectContaining({ hostId: 'owner-id', aiSettings })],
          }),
          expect.anything()
        )
      await userEvent.click(screen.getByText('open existing defaults task'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-model')).toHaveTextContent('override-model')
      )
      saveOutcome = 'success'
      await userEvent.click(screen.getByText('save defaults'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-result')).toHaveTextContent('saved')
      )
      expect(screen.getByTestId('saved-default-model')).toHaveTextContent('override-model')
      await userEvent.click(screen.getByText('new defaults conversation'))
      await waitFor(() =>
        expect(screen.getByTestId('saved-default-model')).toHaveTextContent('project-model')
      )
      await waitFor(() => expect(screen.getByTestId('chat-message-input')).toHaveFocus())
      await openQuickPhrases()
      expect(
        await screen.findByTestId('project-quick-phrase-option-project-review')
      ).toHaveTextContent('Review saved project')
    }
  )

  test('rejects an unqualified remote project save when its owner address and project key collide with native IPC', async () => {
    const identity = {
      deviceId: 'current-app-ipc',
      runtimeInstanceId: 'current-runtime',
      provenance: 'local-ipc' as const,
    }
    const native = qualifyLocalRuntimeSource(
      createDevice({
        device_id: identity.deviceId,
        runtime_instance_id: identity.runtimeInstanceId,
        device_type: 'local',
        executor_version: '2.0.21',
      }),
      identity
    )
    const historical = createDevice({
      id: 2,
      device_id: identity.deviceId,
      runtime_instance_id: 'historical-runtime',
      device_type: 'remote',
      is_default: false,
      executor_version: '2.0.21',
    })
    const work = createRuntimeWork({
      projects: ['native', 'remote'].map((source, index) => ({
        project: {
          id: 7 + index,
          key:
            source === 'remote'
              ? 'wegent-remote:current-app-ipc:same-project-key'
              : 'same-project-key',
          name: `${source} project`,
          source: source === 'remote' ? 'remote_project' : 'local_project',
          ownerDeviceId: identity.deviceId,
          ownerProjectKey: 'same-project-key',
          roots: [{ kind: 'local', path: `/workspace/${source}` }],
        },
        deviceWorkspaces: [
          {
            deviceId: identity.deviceId,
            workspacePath: `/workspace/${source}`,
            workspaceSource: source === 'remote' ? 'remote' : 'local',
            mapped: true,
            available: true,
            tasks: [],
          },
        ],
        totalTasks: 0,
      })),
      totalTasks: 0,
    })
    work.projects[0].project = qualifyLocalRuntimeSource(work.projects[0].project, identity)
    work.projects[0].deviceWorkspaces[0] = qualifyLocalRuntimeSource(
      work.projects[0].deviceWorkspaces[0],
      identity
    )
    const upsert = vi.fn().mockResolvedValue({ accepted: true })
    const projectPlugins = vi.fn()
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([native, historical]),
      } as WorkbenchServices['deviceApi'],
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(work),
        upsertLocalRuntimeProject: upsert,
      }) as WorkbenchServices['runtimeWorkApi'],
      projectDevicePluginApi: projectPlugins,
    })
    function SaveProbe() {
      const workbench = useWorkbench()
      const [result, setResult] = useState('pending')
      return (
        <>
          <span data-testid="colliding-project-ready">
            {workbench.state.runtimeWork ? 'ready' : 'loading'}
          </span>
          <span data-testid="colliding-project-save-result">{result}</span>
          <button
            type="button"
            data-testid="save-colliding-remote-project-button"
            onClick={() =>
              void workbench
                .updateLocalRuntimeProject({
                  deviceId: identity.deviceId,
                  projectKey: 'same-project-key',
                  name: 'Edited remote project',
                  roots: ['/workspace/remote'],
                })
                .then(
                  () => setResult('saved'),
                  () => setResult('rejected')
                )
            }
          >
            Save colliding remote project
          </button>
        </>
      )
    }
    render(
      <WorkbenchProvider
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
        syncRemoteProjects={false}
        loadTaskComposerCatalogs={false}
      >
        <SaveProbe />
      </WorkbenchProvider>
    )
    await waitFor(() =>
      expect(screen.getByTestId('colliding-project-ready')).toHaveTextContent('ready')
    )
    await userEvent.click(screen.getByText('Save colliding remote project'))
    await waitFor(() =>
      expect(screen.getByTestId('colliding-project-save-result')).toHaveTextContent('rejected')
    )
    expect(upsert).not.toHaveBeenCalled()
    expect(projectPlugins).not.toHaveBeenCalled()
  })

  test('updates the global new-task model from a follow-global local project', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: {
                id: 7,
                key: 'project-7',
                name: 'Wegent',
                source: 'local_project',
                aiSettings: {
                  modelSelection: null,
                },
              },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          totalTasks: 0,
        })
      ),
    })
    const models: UnifiedModel[] = [
      {
        name: 'global-model',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-provider',
          ui: {
            family: 'codex-provider',
            reasoningEfforts: ['low', 'medium', 'high'],
          },
        },
      },
      {
        name: 'override-model',
        type: 'runtime',
        provider: 'local',
        config: {
          weworkModelKind: 'codex-provider',
          ui: {
            family: 'codex-provider',
            reasoningEfforts: ['low', 'medium', 'high'],
          },
        },
      },
    ]
    const updateCurrentUser = vi.fn().mockResolvedValue({})
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbenchForUser(
      <ProjectSendProbe />,
      {
        id: 1,
        user_name: 'alice',
        email: 'a@b.c',
        preferences: {
          wework_new_chat_model_selection: {
            modelName: 'global-model',
            modelType: 'runtime',
            options: { reasoning: 'medium' },
          },
        },
      },
      services
    )

    await userEvent.click(await screen.findByText('select project'))
    await waitFor(() =>
      expect(screen.getByTestId('project-selected-model')).toHaveTextContent('global-model')
    )

    await userEvent.click(screen.getByText('select override model'))
    await userEvent.click(screen.getByText('set high reasoning'))

    await waitFor(() =>
      expect(updateCurrentUser).toHaveBeenLastCalledWith({
        preferences: {
          wework_new_chat_model_selection: {
            modelName: 'override-model',
            modelType: 'runtime',
            options: expect.objectContaining({ reasoning: 'high' }),
          },
        },
      })
    )

    await userEvent.click(screen.getByText('start new project chat'))

    await waitFor(() =>
      expect(screen.getByTestId('project-selected-model')).toHaveTextContent('override-model')
    )
    expect(screen.getByTestId('project-reasoning-effort')).toHaveTextContent('high')
  })

  test('stores one canonical model identity for selection and execution', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({
          data: [
            {
              name: 'shared-model',
              type: 'user',
              namespace: 'default',
              resourceUserId: 1,
              provider: 'cloud',
              config: {
                weworkModelKind: 'model-interface',
                ui: { family: 'model-interface', controls: ['collaborationMode'] },
              },
              runtime: { family: 'openai.openai-responses' },
            },
          ],
        }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('enable plan mode'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'shared-model',
        modelType: 'user',
        modelSelection: {
          modelName: 'shared-model',
          modelType: 'user',
          options: {
            collaborationMode: 'plan',
            reasoning: 'high',
            weworkCloudModelNamespace: 'default',
            weworkCloudModelResourceUserId: '1',
            weworkCloudModelUpstreamApiFormat: 'openai-responses',
            weworkCloudModelNativeToolSearch: 'false',
            weworkCloudModelNativeNamespaceTools: 'false',
          },
        },
      })
    )
  })

  test('forwards the selected Claude executable to local runtime task creation', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
      })),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            device_type: 'app',
          }),
        ]),
      },
      modelApi: {
        listModels: vi.fn().mockResolvedValue({
          data: [
            {
              name: 'local-model:claude-test',
              type: 'runtime',
              provider: 'local',
              displayName: 'Claude test model',
              modelId: 'claude-upstream-model',
              config: { weworkModelKind: 'model-interface' },
            },
          ],
        }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await waitFor(() =>
      expect(screen.getByTestId('project-model-names')).toHaveTextContent('local-model:claude-test')
    )
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send with claude runtime'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'claude_code',
        runtimeExecutablePath: '/tmp/claude',
        modelId: 'local-model:claude-test',
        modelType: 'runtime',
        modelOptions: expect.objectContaining({ reasoning: 'high' }),
        modelSelection: {
          modelName: 'local-model:claude-test',
          modelType: 'runtime',
          options: { collaborationMode: 'default', reasoning: 'high' },
        },
      })
    )
  })

  test('shows a goal-first pending goal in the newly opened runtime pane', async () => {
    const createRuntimeTask =
      deferred<
        Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
      >()
    const getRuntimeGoal = deferred<RuntimeGoalGetResponse>()
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(initialRuntimeWork),
      createRuntimeTask: vi.fn().mockReturnValue(createRuntimeTask.promise),
      getRuntimeGoal: vi.fn().mockReturnValue(getRuntimeGoal.promise),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderStrictWorkbench(<RuntimePaneSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    await userEvent.click(await screen.findByText('select mapped project workspace'))
    await userEvent.click(screen.getByText('set pane goal'))
    expect(screen.getByTestId('pane-goal-draft-active')).toHaveTextContent('active')
    await userEvent.click(screen.getByText('set pane input'))
    await userEvent.click(screen.getByText('send pane input'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('pane-goal-objective')).toHaveTextContent('修复 CI')

    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await act(async () => {
      createRuntimeTask.resolve({
        accepted: true,
        deviceId: 'device-1',
        taskId: request.taskId,
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
      })
      await createRuntimeTask.promise
    })

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}:/workspace/project-alpha`
      )
    )
    await waitFor(() => expect(runtimeWorkApi.getRuntimeGoal).toHaveBeenCalled())
    await act(async () => {
      getRuntimeGoal.resolve({ accepted: true, goal: null })
      await getRuntimeGoal.promise
    })

    expect(screen.getByTestId('pane-goal-objective')).toHaveTextContent('修复 CI')
  })

  test.each(['refresh'] as const)(
    'preserves the next blank draft when the previous task finishes delayed %s',
    async phase => {
      const initialWork = createRuntimeWork({ projects: [], chats: [], totalTasks: 0 })
      const creation =
        deferred<
          Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
        >()
      const refresh = deferred<RuntimeWorkListResponse>()
      let taskStarted = false
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn(() =>
          taskStarted && phase === 'refresh' ? refresh.promise : Promise.resolve(initialWork)
        ),
        createRuntimeTask: vi.fn(() => {
          taskStarted = true
          return creation.promise
        }),
      })
      const services = createWorkbenchServices({
        deviceApi: {
          listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
        } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      })
      renderWorkbench(<ProjectSendProbe />, services)
      await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1))
      await userEvent.click(screen.getByText('select standalone device'))
      await userEvent.click(screen.getByText('set input'))
      await userEvent.click(screen.getByText('send'))
      await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
      const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
      const accepted = {
        accepted: true,
        deviceId: 'device-1',
        taskId: request.taskId,
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
      }
      if (phase === 'refresh') {
        await act(async () => creation.resolve(accepted))
        await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2))
      }
      await userEvent.click(screen.getByText('start new chat'))
      await userEvent.click(screen.getByText('set input'))
      const nextDraftKey = screen.getByTestId('standalone-chat-key').textContent
      expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
      await act(async () => {
        creation.resolve(accepted)
        refresh.resolve(initialWork)
      })
      await waitFor(() => expect(screen.getByTestId('sending-state')).toHaveTextContent('idle'))
      expect(screen.getByTestId('standalone-chat-key').textContent).toBe(nextDraftKey)
      expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    }
  )

  test('returns to the committed project pane after creating a runtime task', async () => {
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(initialRuntimeWork),
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-1',
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
      }),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimePaneSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    await userEvent.click(await screen.findByText('select mapped project workspace'))
    await userEvent.click(screen.getByText('set pane input'))
    await userEvent.click(screen.getByText('send pane input'))

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-created:/workspace/project-alpha'
      )
    )
    expect(screen.getByTestId('pane-message-roles')).toHaveTextContent('user:修复 CI')

    const focusRequest = vi.fn()
    window.addEventListener('wework:focus-new-chat-composer', focusRequest, { once: true })
    const previousBlankChatKey = Number(
      screen.getByTestId('runtime-pane-standalone-chat-key').textContent
    )
    await userEvent.click(screen.getByText('start new project task'))

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    )
    await waitFor(() => expect(focusRequest).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('active-pane-key')).toHaveTextContent('project:7')
    expect(screen.getByTestId('pane-message-roles')).toHaveTextContent('')
    expect(screen.getByTestId('pane-goal-draft-active')).toHaveTextContent('inactive')
    expect(screen.getByTestId('runtime-pane-standalone-chat-key')).toHaveTextContent(
      String(previousBlankChatKey + 1)
    )
  })

  test('sends through the selected project immediately after the project pane commits', async () => {
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(initialRuntimeWork),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        getHomeDirectory: vi.fn().mockRejectedValue(new Error('remote mkdir is unavailable')),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimePaneSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    flushSync(() => screen.getByText('start new project task').click())
    flushSync(() => screen.getByText('set pane input').click())
    screen.getByText('send pane input').click()

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 22,
        deviceId: 'device-1',
        message: '修复 CI',
      })
    )
    expect(services.deviceApi.getHomeDirectory).not.toHaveBeenCalled()
  })

  test('sends remote project tasks directly to the device in local-first mode', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'remote-device',
                  deviceName: 'Remote Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  workspaceSource: 'remote',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
              totalTasks: 0,
            },
          ],
          chats: [],
          totalTasks: 0,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {},
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([
          createDevice(),
          createDevice({
            id: 2,
            device_id: 'remote-device',
            name: 'Remote Device',
            device_type: 'remote',
            is_default: false,
          }),
        ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
    })

    renderWorkbench(<RuntimePaneSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    flushSync(() => screen.getByText('start new project task').click())
    flushSync(() => screen.getByText('set pane input').click())
    screen.getByText('send pane input').click()

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        deviceWorkspaceId: 22,
        deviceId: 'remote-device',
        message: '修复 CI',
      })
    )
  })

  test('keeps streamed assistant content when the resolved address adds a workspace path', async () => {
    const streamHandlers: ChatStreamHandlers[] = []
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers.push(handlers)
      return vi.fn(() => {
        const index = streamHandlers.indexOf(handlers)
        if (index >= 0) streamHandlers.splice(index, 1)
      })
    })
    const createRuntimeTask =
      deferred<
        Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
      >()
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(initialRuntimeWork),
      createRuntimeTask: vi.fn().mockReturnValue(createRuntimeTask.promise),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-created',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimePaneSendProbe />, services)

    await waitFor(() => expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1'))
    await userEvent.click(await screen.findByText('select mapped project workspace'))
    await userEvent.click(screen.getByText('set pane input'))
    await userEvent.click(screen.getByText('send pane input'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() => expect(streamHandlers.some(handler => handler.onChatChunk)).toBe(true))
    await act(async () => {
      const startPayload = {
        taskId: request.taskId,
        subtaskId: '102',
        deviceId: 'device-1',
      }
      const chunkPayload = {
        taskId: request.taskId,
        subtaskId: '102',
        itemId: 'assistant-streamed-answer',
        content: 'streamed answer',
        offset: 0,
        deviceId: 'device-1',
      }
      streamHandlers.forEach(handler => {
        handler.onChatStart?.(startPayload)
        handler.onChatChunk?.(chunkPayload)
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('pane-message-roles')).toHaveTextContent(
        'assistant:streamed answer'
      )
    )

    await act(async () => {
      createRuntimeTask.resolve({
        accepted: true,
        deviceId: 'device-1',
        taskId: request.taskId,
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
      })
      await createRuntimeTask.promise
    })

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}:/workspace/project-alpha`
      )
    )
    expect(screen.getByTestId('pane-message-roles')).toHaveTextContent('user:修复 CI')
    expect(screen.getByTestId('pane-message-roles')).toHaveTextContent('assistant:streamed answer')
  })

  afterEach(() => {
    vi.useRealTimers()
    resetRuntimeConversationQueueControllersForTests()
    clearRuntimeConversationCacheForTests()
    resetRuntimeTerminalContextForTests()
  })

  beforeEach(() => {
    clearRuntimeConversationCacheForTests()
  })

  test.each([true, false])(
    'opens the runtime route and shows thinking while runtime task creation is pending (sync=%s)',
    async syncRuntimeTaskLifecycle => {
      const createRuntimeTask =
        deferred<
          Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
        >()
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    deviceId: 'device-1',
                    deviceName: 'Project Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
              },
            ],
            totalTasks: 0,
          })
        ),
        createRuntimeTask: vi.fn().mockReturnValue(createRuntimeTask.promise),
      })
      const services = createWorkbenchServices({
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      })

      const lifecycleStore = new RuntimeTaskLifecycleStore('pending-create')
      const view = (sync: boolean) => (
        <WorkbenchProvider
          taskRouteActive
          services={services}
          syncRuntimeTaskLifecycle={sync}
          lifecycleStore={lifecycleStore}
          user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        >
          <WorkbenchProbeSessionProvider>
            <ProjectSendProbe />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
      )
      const { rerender } = render(view(syncRuntimeTaskLifecycle))

      await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
      await userEvent.click(screen.getByText('select project'))
      await userEvent.click(screen.getByText('set input'))
      await userEvent.click(screen.getByText('send'))

      await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
      const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
      expect(request.taskId).toMatch(/^runtime-/)
      expect(parseRuntimeTaskRoute(window.location.pathname, window.location.search)).toEqual({
        deviceId: 'device-1',
        taskId: request.taskId,
      })
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
      expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('正在思考')

      rerender(view(false))
      expect(
        lifecycleStore.getTask({ deviceId: 'device-1', taskId: request.taskId })?.turn.phase
      ).toBe('submitting')
      await act(async () => {
        createRuntimeTask.resolve({
          accepted: true,
          deviceId: 'device-1',
          taskId: request.taskId,
          workspacePath: '/workspace/project-alpha',
          runtime: 'claude_code',
        })
      })
      expect(
        lifecycleStore.getTask({ deviceId: 'device-1', taskId: request.taskId })?.turn.phase
      ).toBe('awaiting')
      await waitFor(() => expect(screen.getByTestId('sending-state')).toHaveTextContent('idle'))
      expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('正在思考')
    }
  )

  test('clears thinking when a created runtime task transcript is already complete', async () => {
    const createdClientMessageId = deferred<string | undefined>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => {
        createdClientMessageId.resolve(request.clientUserMessageId)
        return {
          accepted: true,
          deviceId: 'device-1',
          taskId: request.taskId,
          workspacePath: '/workspace/project-alpha',
          runtime: 'claude_code',
        }
      }),
      getRuntimeTranscript: vi.fn(async (address: RuntimeTaskAddress) => ({
        taskId: address.taskId,
        workspacePath: address.workspacePath ?? '/workspace/project-alpha',
        runtime: 'claude_code',
        running: false,
        messages: [
          {
            id: `${address.taskId}:user:1`,
            role: 'user',
            content: '修复 CI',
            status: 'done',
            clientUserMessageId: await createdClientMessageId.promise,
          },
          {
            id: `${address.taskId}:assistant:1`,
            role: 'assistant',
            content: 'done answer',
            status: 'done',
            completedAt: 1_787_252_400_000,
          },
        ],
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('message-roles')).toHaveTextContent('assistant'))
    expect(screen.getByTestId('message-roles')).toHaveTextContent('assistant:done answer')
    await waitFor(() => expect(screen.queryByTestId('thinking-indicator')).not.toBeInTheDocument())
  })

  test('renders image attachments immediately when creating a runtime task', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:runtime-message-image-preview')
    URL.revokeObjectURL = vi.fn()
    localStorage.setItem('auth_token', 'token-1')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        blob: vi.fn().mockResolvedValue(new Blob(['image'], { type: 'image/png' })),
      })
    )
    const createResponse =
      deferred<
        Awaited<ReturnType<NonNullable<WorkbenchServices['runtimeWorkApi']>['createRuntimeTask']>>
      >()
    const transcript = deferred<RuntimeTranscriptResponse>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn().mockReturnValue(createResponse.promise),
      getRuntimeTranscript: vi.fn().mockReturnValue(transcript.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('add image attachment'))
    expect(screen.getByTestId('project-attachment-count')).toHaveTextContent('1')
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('project-attachment-count')).toHaveTextContent('0')
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentIds: [45],
      })
    )
    const previews = await screen.findAllByTestId('message-image-preview')
    expect(
      previews.some(preview => preview.getAttribute('src') === 'blob:runtime-message-image-preview')
    ).toBe(true)

    await act(async () => {
      createResponse.resolve({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
      })
      await createResponse.promise
    })
  })

  test('restores the draft and image attachment when runtime task creation fails', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: false,
        deviceId: 'device-1',
        taskId: 'runtime-rejected',
        error: 'create rejected',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('add image attachment'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('project-attachment-count')).toHaveTextContent('1')
    )
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('pane-session-error')).toHaveTextContent(
      i18n.t('workbench.project_chat_send_failed')
    )
  })

  test('restores a rejected standalone draft to the blank chat scope', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: false,
        deviceId: 'device-1',
        taskId: 'standalone-rejected',
        error: 'standalone create rejected',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(services.deviceApi.listDevices).toHaveBeenCalled())
    await userEvent.click(await screen.findByText('start standalone chat'))
    await userEvent.click(screen.getByText('select standalone device'))
    await waitFor(() =>
      expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-1')
    )
    const blankChatKey = screen.getByTestId('standalone-chat-key').textContent
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('add image attachment'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    )
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(blankChatKey ?? '')
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('project-attachment-count')).toHaveTextContent('1')
    expect(screen.getByTestId('pane-session-error')).toHaveTextContent(
      i18n.t('workbench.project_chat_send_failed')
    )
  })

  test('uploads local image attachments before creating a cloud runtime task', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'claude_code',
      })),
    })
    const uploadLocalAttachmentToCloud = vi
      .fn()
      .mockResolvedValue(createImageAttachment({ id: 46 }))
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      attachmentApi: {
        uploadAttachment: vi.fn(),
        uploadLocalAttachmentToCloud,
      },
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('add local image attachment'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    expect(uploadLocalAttachmentToCloud).toHaveBeenCalledWith(
      expect.objectContaining({
        id: -45,
        filename: 'photo.png',
        local_path: LOCAL_IMAGE_ATTACHMENT_PATH,
      })
    )
    expect(request.attachmentIds).toEqual([46])
    expect(request.attachments).toEqual([
      expect.objectContaining({
        id: 46,
        filename: 'photo.png',
        mime_type: 'image/png',
      }),
    ])
  })

  test('creates a runtime task from an explicitly opened standalone workspace', async () => {
    const updateCurrentUser = vi.fn().mockResolvedValue({})
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork({ projects: [] })),
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-1',
        taskId: 'standalone-created',
        workspacePath: '/workspace/direct-codex',
        runtime: 'codex',
      }),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'standalone-created',
        workspacePath: '/workspace/direct-codex',
        runtime: 'codex',
        messages: [{ id: 'assistant-1', role: 'assistant', content: 'started' }],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      userApi: {
        updateCurrentUser,
      } as Partial<WorkbenchServices['userApi']> as WorkbenchServices['userApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('open standalone workspace')).toBeInTheDocument())
    await userEvent.click(screen.getByText('open standalone workspace'))
    await waitFor(() => expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/direct-codex',
    })
    expect(`${window.location.pathname}${window.location.search}`).toBe('/')
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        runtimeProjectKey: '/workspace/direct-codex',
        message: '修复 CI',
      })
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty('projectId')
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty(
      'deviceWorkspaceId'
    )
    expect(updateCurrentUser).not.toHaveBeenCalled()
  })

  test('forwards the assigned Team without overriding it with the global model', async () => {
    const prepareRuntimeTask = vi.fn(async () => undefined)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: '/workspace/team-task',
        runtime: 'codex',
        runtimeHandle: { wegentTeam: { id: 1880 } },
      })),
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({
          data: [
            {
              name: 'global-model',
              type: 'runtime',
              provider: 'local',
              config: { weworkModelKind: 'codex-provider' },
            },
          ],
        }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })
    renderWorkbench(<ProjectSendProbe prepareRuntimeTask={prepareRuntimeTask} />, services)
    await userEvent.click(await screen.findByText('select project'))
    await waitFor(() =>
      expect(screen.getByTestId('project-selected-model')).toHaveTextContent('global-model')
    )

    await userEvent.click(screen.getByTestId('send-assigned-team-task'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        wegentTeamId: 1880,
        modelId: undefined,
        modelSelection: null,
        message: 'Run assigned Team',
      })
    )
    expect(prepareRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeHandle: { wegentTeam: { id: 1880 } } })
    )
  })

  test('creates an Issue task in its prepared execution environment workspace', async () => {
    const onOptimisticOpen = vi.fn()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: `/workspace/worktrees/${request.taskId}/prepared-environment`,
        runtime: 'codex',
      })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <ProjectSendProbe onPreparedEnvironmentOptimisticOpen={onOptimisticOpen} />,
      services
    )

    await waitFor(() =>
      expect(screen.getByText('send prepared environment task')).toBeInTheDocument()
    )
    await userEvent.click(screen.getByText('send prepared environment task'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'shared-environment-device',
        workspacePath: '/workspace/prepared-environment',
        execution: {
          workspace: { source: 'git_worktree' },
        },
        message: '处理项目 Issue',
        title: '核对人工交付证据',
        modelId: 'deepseek-v4-pro',
        modelType: 'public',
        modelOptions: {
          collaborationMode: 'default',
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
        modelSelection: {
          modelName: 'deepseek-v4-pro',
          modelType: 'public',
          options: {
            weworkCloudModelNamespace: 'default',
            weworkCloudModelResourceUserId: '0',
          },
        },
      })
    )
    expect(onOptimisticOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeHandle: {
          modelSelection: {
            modelName: 'deepseek-v4-pro',
            modelType: 'public',
            options: {
              weworkCloudModelNamespace: 'default',
              weworkCloudModelResourceUserId: '0',
            },
          },
        },
      })
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty(
      'standaloneChatWorkspace'
    )
  })

  test('blocks a prepared execution environment that is known to be offline', async () => {
    const listDevices = vi.fn().mockResolvedValue([
      createDevice({
        device_id: 'shared-environment-device',
        status: 'offline',
        client_ip: '10.0.0.2',
      }),
    ])
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByText('send prepared environment task'))

    await waitFor(() =>
      expect(screen.getByTestId('workbench-error')).toHaveTextContent('10.0.0.2 当前不可用')
    )
    expect(runtimeWorkApi.createRuntimeTask).not.toHaveBeenCalled()
  })

  test('registers multiple selected local folders as one Codex project', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(createRuntimeWork({ projects: [] }))
        .mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: {
                  key: 'multi-project',
                  stateDeviceId: 'device-1',
                  name: 'web',
                  source: 'local_project',
                  roots: [
                    { kind: 'local', path: '/workspace/web' },
                    { kind: 'local', path: '/workspace/api' },
                  ],
                },
                deviceWorkspaces: [
                  {
                    id: 101,
                    deviceId: 'device-1',
                    deviceName: 'Local Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/web',
                    workspaceKind: 'workspace',
                    workspaceSource: 'local',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
                totalTasks: 0,
              },
            ],
          })
        ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)
    await userEvent.click(await screen.findByText('open multi-root workspace'))

    await waitFor(() => expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenCalledWith({
      deviceId: 'device-1',
      projectKey: expect.any(String),
      name: 'web',
      roots: ['/workspace/web', '/workspace/api'],
    })
    expect(runtimeWorkApi.openRuntimeWorkspace).not.toHaveBeenCalled()
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('web')

    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))
    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        runtimeProjectKey: 'multi-project',
        runtimeWorkspaceRoots: ['/workspace/web', '/workspace/api'],
      })
    )
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty('projectId')
    expect(runtimeWorkApi.createRuntimeTask.mock.calls[0][0]).not.toHaveProperty(
      'deviceWorkspaceId'
    )
  })

  test('selects the newly registered project when another project shares its folder', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(createRuntimeWork({ projects: [] }))
        .mockResolvedValue(
          createRuntimeWork({
            projects: [
              {
                project: {
                  key: 'existing-project',
                  stateDeviceId: 'device-1',
                  name: 'Existing Product',
                },
                deviceWorkspaces: [
                  {
                    id: 200,
                    deviceId: 'device-1',
                    workspacePath: '/workspace/product',
                    workspaceKind: 'workspace',
                    workspaceSource: 'local',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
                totalTasks: 0,
              },
              {
                project: {
                  key: 'multi-project',
                  stateDeviceId: 'device-1',
                  name: 'Product',
                },
                deviceWorkspaces: [
                  {
                    id: 201,
                    deviceId: 'device-1',
                    deviceName: 'Local Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/product',
                    workspaceKind: 'workspace',
                    workspaceSource: 'local',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
                totalTasks: 0,
              },
            ],
          })
        ),
      upsertLocalRuntimeProject: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-1',
        projectKey: 'multi-project',
        name: 'Product',
        roots: ['/workspace/product'],
        runtime: 'codex',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)
    await userEvent.click(await screen.findByText('create named local project'))

    await waitFor(() => expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenCalledWith({
      deviceId: 'device-1',
      projectKey: expect.any(String),
      name: 'Product',
      roots: ['/workspace/product'],
    })
    expect(runtimeWorkApi.openRuntimeWorkspace).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent(/^Product$/)
    )
    expect(readLastProjectId(JSON.stringify(['', 1]))).toBe(
      runtimeProjectUiId({
        key: 'multi-project',
        stateDeviceId: 'device-1',
        name: 'Product',
      })
    )
    await userEvent.click(screen.getByText('refresh work lists'))
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(3))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent(/^Product$/)
    expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('2')
  })

  test('resolves the local-device CLI alias to the real local executor device', async () => {
    const localDevice = createDevice({
      device_id: 'device-real-local',
      name: 'This Mac',
      device_type: 'local',
      status: 'online',
      is_default: true,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork({ projects: [] })),
      openRuntimeWorkspace: vi.fn().mockResolvedValue({
        accepted: true,
        workspacePath: '/workspace/cli-codex',
        runtime: 'codex',
      }),
      createRuntimeTask: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-real-local',
        taskId: 'cli-created',
        workspacePath: '/workspace/cli-codex',
        runtime: 'codex',
      }),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([localDevice]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByText('open cli local-device workspace')).toBeInTheDocument()
    )
    await userEvent.click(screen.getByText('open cli local-device workspace'))

    await waitFor(() => expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'local-device',
      workspacePath: '/workspace/cli-codex',
      label: 'CLI Project',
    })
    await waitFor(() =>
      expect(screen.getByTestId('current-project-name')).toHaveTextContent('CLI Project')
    )
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-real-local')
    expect(screen.getByTestId('current-project-device-id')).toHaveTextContent('device-real-local')
    expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent(
      '/workspace/cli-codex'
    )

    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-real-local',
        runtimeProjectKey: '/workspace/cli-codex',
        message: '修复 CI',
      })
    )
  })

  test('keeps the opened cloud standalone workspace device after a work list refresh', async () => {
    const cloudDevice = createDevice({
      id: 21,
      device_id: 'device-cloud',
      name: 'Cloud Device',
      device_type: 'cloud',
    })
    const localDevice = createDevice({
      id: 22,
      device_id: 'device-local',
      name: 'This Mac',
      device_type: 'local',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork({ projects: [] })),
      openRuntimeWorkspace: vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-cloud',
        workspacePath: '/workspace/cloud',
        runtime: 'codex',
      }),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([cloudDevice, localDevice]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(screen.getByText('open cloud standalone workspace'))
    await waitFor(() => expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-cloud')
    expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent('/workspace/cloud')

    await userEvent.click(screen.getByText('refresh work lists'))
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork.mock.calls.length).toBeGreaterThan(1))
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-cloud')
    expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent('/workspace/cloud')
  })

  test('deduplicates a fresh local project over an aliased cloud workspace after refresh', async () => {
    const localDevice = createDevice({
      id: 31,
      device_id: 'device-local',
      runtime_instance_id: 'shared-runtime',
      name: 'This Mac',
      device_type: 'local',
    })
    const cloudDevice = createDevice({
      id: 32,
      device_id: 'device-cloud',
      runtime_instance_id: 'shared-runtime',
      name: 'Cloud Device',
      device_type: 'cloud',
    })
    const localRuntimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'local-project', name: 'Cloud Repo', source: 'local_project' },
          deviceWorkspaces: [
            {
              id: null,
              projectId: null,
              deviceId: 'device-local',
              deviceName: 'This Mac',
              deviceStatus: 'online',
              workspacePath: '/workspace/cloud',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'local-task-1',
                  workspacePath: '/workspace/cloud',
                  title: 'Local task',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const cloudRuntimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 50, key: 'cloud-project', name: 'Cloud Repo', source: 'legacy_root' },
          deviceWorkspaces: [
            {
              id: 51,
              projectId: 50,
              deviceId: 'device-cloud',
              deviceName: 'Cloud Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/cloud',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cloudListDevices = vi
      .fn()
      .mockResolvedValueOnce([cloudDevice])
      .mockResolvedValue([{ ...cloudDevice, app_device_id: 'device-local' }])
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(localRuntimeWork),
      openRuntimeWorkspace: vi.fn().mockImplementation(async ({ deviceId, workspacePath }) => ({
        accepted: true,
        deviceId,
        workspacePath,
        runtime: 'codex',
      })),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([localDevice, cloudDevice]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: cloudListDevices,
        listRuntimeWork: vi.fn().mockResolvedValue(cloudRuntimeWork),
      },
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(screen.getByText('open cloud standalone workspace'))
    await waitFor(() => expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-cloud')

    await userEvent.click(screen.getByText('open local workspace over cloud path'))
    await waitFor(() => expect(runtimeWorkApi.openRuntimeWorkspace).toHaveBeenCalledTimes(2))

    await userEvent.click(screen.getByText('refresh work lists'))
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork.mock.calls.length).toBeGreaterThan(1))
    await waitFor(() => expect(cloudListDevices.mock.calls.length).toBeGreaterThan(1))

    // The legacy directory record attaches to its unique named project after alias discovery.
    expect(screen.getByTestId('runtime-project-count')).toHaveTextContent('1')
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-local')
  })

  test('removes a standalone workspace through the local runtime when its list is stale', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork()),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(screen.getByText('open standalone workspace'))
    await waitFor(() =>
      expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent(
        '/workspace/direct-codex'
      )
    )
    await userEvent.click(screen.getByText('remove standalone workspace'))

    await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'device-1',
      projectKey: '/workspace/direct-codex',
      workspacePath: '/workspace/direct-codex',
    })
    expect(services.projectApi.deleteProject).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent('none')
    )
  })

  test('creates a device workspace project first without refreshing the runtime list', async () => {
    const createdProject = createProject({
      id: 88,
      name: 'New Runtime Project',
      config: { mode: 'workspace' },
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork()),
      prepareDeviceWorkspace: vi.fn().mockResolvedValue({
        preparedAction: 'selected',
        mapping: {
          id: 44,
          projectId: 88,
          deviceId: 'device-1',
          workspacePath: '/workspace/new-runtime-project',
          label: 'workspace',
        },
      }),
    })
    const services = createWorkbenchServices({
      projectApi: {
        createProject: vi.fn().mockResolvedValue(createdProject),
      } as Partial<WorkbenchServices['projectApi']> as WorkbenchServices['projectApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByText('create runtime project'))
    await waitFor(() => expect(runtimeWorkApi.prepareDeviceWorkspace).toHaveBeenCalledTimes(1))

    expect(services.projectApi.createProject).toHaveBeenCalledWith({
      name: 'New Runtime Project',
      description: '',
      config: { mode: 'workspace' },
    })
    expect(runtimeWorkApi.prepareDeviceWorkspace).toHaveBeenCalledWith({
      projectId: 88,
      deviceId: 'device-1',
      workspacePath: '/workspace/new-runtime-project',
      action: 'select',
    })
    expect(screen.getByTestId('mutation-project-name')).toHaveTextContent('New Runtime Project')
    expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(
      'New Runtime Project|Wegent'
    )
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1)
  })

  test('removes a multi-root local runtime project through its primary root', async () => {
    const multiRootRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: 'product',
            name: 'Product',
            source: 'local_project',
            roots: [
              { kind: 'local', path: '/workspace/web' },
              { kind: 'local', path: '/workspace/api' },
            ],
          },
          deviceWorkspaces: [
            {
              id: 11,
              deviceId: 'device-1',
              workspacePath: '/workspace/web',
              available: true,
              tasks: [],
            },
            {
              id: 12,
              deviceId: 'device-1',
              workspacePath: '/workspace/api',
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(multiRootRuntimeWork)
        .mockResolvedValue(createRuntimeWork({ projects: [], totalTasks: 0 })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Product')
    )
    await userEvent.click(screen.getByText('remove runtime project'))

    await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'device-1',
      projectKey: 'product',
      workspacePath: '/workspace/web',
    })
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
  })

  test('does not restore a removed workspace under different project and device identities', async () => {
    const cloudRuntimeWork = deferred<RuntimeWorkListResponse>()
    const staleRuntimeWork = createRuntimeWork()
    writeCachedRemoteRuntimeWork(workbenchCacheScope(JSON.stringify(['', 1]), 1), staleRuntimeWork)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(staleRuntimeWork)
        .mockResolvedValue(createRuntimeWork({ projects: [], totalTasks: 0 })),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          {
            id: 1,
            device_id: 'device-1',
            name: 'Project Device',
            status: 'online',
            is_default: false,
            device_type: 'remote',
            bind_shell: 'claudecode',
          },
        ]),
        listRuntimeWork: vi.fn(() => cloudRuntimeWork.promise),
      },
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Wegent')
    )
    await userEvent.click(screen.getByText('remove runtime project'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
    expect(
      JSON.parse(
        localStorage.getItem(
          `wework.workbench.remoteRuntimeWork.v4.${encodeURIComponent(workbenchCacheScope(JSON.stringify(['', 1]), 1))}`
        ) ?? '{}'
      ).runtimeWork.projects
    ).toEqual([])

    await act(async () => {
      cloudRuntimeWork.resolve(
        createRuntimeWork({
          projects: [
            {
              project: { id: 8, key: 'cloud-project', name: 'Restored Wegent' },
              deviceWorkspaces: [
                {
                  id: 23,
                  projectId: 8,
                  deviceId: 'cloud-device',
                  deviceName: 'Cloud Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
              totalTasks: 0,
            },
          ],
          totalTasks: 0,
        })
      )
    })

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
  })

  test('renames and removes unavailable runtime projects through runtime-work metadata APIs', async () => {
    const unavailableRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'offline',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: false,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(unavailableRuntimeWork),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() => expect(screen.getByText('rename runtime project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('rename runtime project'))
    await waitFor(() => expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      name: 'Hello project',
    })
    expect(services.projectApi.updateProject).not.toHaveBeenCalled()

    await userEvent.click(screen.getByText('remove runtime project'))
    await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
    })
    expect(services.projectApi.deleteProject).not.toHaveBeenCalled()
  })

  test('removes an offline cloud project locally without calling the target device', async () => {
    const offlineCloudRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, key: '/cloud/project-alpha', name: 'Offline Cloud Project' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'cloud-device',
              remoteHostId: 'cloud-device',
              deviceName: 'Cloud Device',
              deviceStatus: 'offline',
              workspacePath: '/cloud/project-alpha',
              workspaceSource: 'remote',
              mapped: true,
              available: false,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const emptyRuntimeWork = createRuntimeWork({ projects: [], totalTasks: 0 })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(emptyRuntimeWork),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([createDevice({ device_id: 'local-device', device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            device_id: 'cloud-device',
            device_type: 'cloud',
            is_default: false,
            status: 'offline',
          }),
        ]),
        listRuntimeWork: vi.fn().mockResolvedValue(offlineCloudRuntimeWork),
      },
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(
        'Offline Cloud Project'
      )
    )
    await userEvent.click(screen.getByText('remove runtime project'))

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
    expect(runtimeWorkApi.removeRuntimeWorkspace).not.toHaveBeenCalled()
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(
        localStorage.getItem(
          `wework.workbench.remoteRuntimeWork.v4.${encodeURIComponent(workbenchCacheScope(JSON.stringify(['', 1]), 1))}`
        ) ?? '{}'
      ).runtimeWork.projects
    ).toEqual([])
  })

  test.each([7, 8, 9])(
    'atomically removes workspace projections while historical project %s is open',
    async selectedProjectId => {
      const initial = createRuntimeWork()
      const owner = initial.projects[0]
      owner.project = {
        ...owner.project,
        key: 'named-project',
        source: 'local_project',
        stateDeviceId: 'device-1',
      }
      const alias = {
        ...owner,
        project: {
          ...owner.project,
          id: 8,
          key: 'old-directory',
          name: 'Old directory',
          source: 'legacy_root' as const,
        },
        deviceWorkspaces: [
          {
            ...owner.deviceWorkspaces[0],
            id: 23,
            projectId: 8,
            tasks: [{ ...owner.deviceWorkspaces[0].tasks[0], taskId: 'alias-task' }],
          },
        ],
        totalTasks: 1,
      }
      const independent = {
        ...owner,
        project: { ...owner.project, id: 9, key: 'independent-project', name: 'Independent' },
        deviceWorkspaces: [
          {
            ...owner.deviceWorkspaces[0],
            id: 24,
            projectId: 9,
            tasks: [{ ...owner.deviceWorkspaces[0].tasks[0], taskId: 'independent-task' }],
          },
        ],
        totalTasks: 1,
      }
      const runtimeWork = {
        ...initial,
        projects: [owner, alias, independent],
        chats: [
          {
            ...owner.deviceWorkspaces[0],
            tasks: [{ ...owner.deviceWorkspaces[0].tasks[0], taskId: 'standalone-task' }],
          },
        ],
        totalTasks: 6,
      }
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(runtimeWork),
      })
      const services = createWorkbenchServices({
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      })
      let current!: ReturnType<typeof useWorkbench>
      const taskId =
        selectedProjectId === 7
          ? 'runtime-a'
          : selectedProjectId === 8
            ? 'alias-task'
            : 'independent-task'
      function RemovalProbe() {
        const workbench = useWorkbench()
        useLayoutEffect(() => {
          current = workbench
        }, [workbench])
        return (
          <>
            <button
              type="button"
              data-testid="select-removal-workspace"
              onClick={() =>
                current.selectProjectWorkspace(
                  selectedProjectId,
                  selectedProjectId === 7 ? 22 : selectedProjectId === 8 ? 23 : 24
                )
              }
            >
              Select workspace
            </button>
            <button
              type="button"
              data-testid="open-removal-history"
              onClick={() =>
                void current.openRuntimeTask({
                  deviceId: 'device-1',
                  workspacePath: '/workspace/project-alpha',
                  taskId,
                })
              }
            >
              Open history
            </button>
            <button
              type="button"
              data-testid="remove-open-runtime-project"
              onClick={() => void current.removeProject(7)}
            >
              Remove project
            </button>
          </>
        )
      }
      const view = renderWorkbench(<RemovalProbe />, services)
      try {
        await waitFor(() => expect(current.state.runtimeWork?.projects).toHaveLength(3))
        await userEvent.click(screen.getByTestId('select-removal-workspace'))
        await userEvent.click(screen.getByTestId('open-removal-history'))
        await waitFor(() => expect(current.state.currentProject?.id).toBe(selectedProjectId))
        expect(current.state.currentRuntimeTask?.taskId).toBe(taskId)
        expect(current.state.standaloneWorkspacePath).toBeNull()
        expect(current.state.selectedDeviceWorkspaceId).not.toBeNull()
        const readsBeforeRemoval = runtimeWorkApi.listRuntimeWork.mock.calls.length
        await userEvent.click(screen.getByTestId('remove-open-runtime-project'))
        await waitFor(() =>
          expect(current.state.runtimeWork?.projects.map(item => item.project.id)).toEqual([9])
        )
        expect(current.state.runtimeWork?.chats).toEqual([])
        expect(current.state.runtimeWork?.totalTasks).toBe(1)
        expect(current.state.currentProject?.id ?? null).toBe(selectedProjectId === 9 ? 9 : null)
        expect(current.state.currentRuntimeTask?.taskId ?? null).toBe(
          selectedProjectId === 9 ? taskId : null
        )
        expect(current.state.selectedDeviceWorkspaceId).toBe(selectedProjectId === 9 ? 24 : null)
        expect(current.state.standaloneWorkspacePath).toBeNull()
        expect(
          parseRuntimeTaskRoute(window.location.pathname, window.location.search)?.taskId ?? null
        ).toBe(selectedProjectId === 9 ? taskId : null)
        expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(readsBeforeRemoval)
      } finally {
        view.unmount()
      }
    }
  )

  test('removes an offline remote project only from the local Codex index', async () => {
    const offlineRemoteRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: '/srv/project-alpha',
            sidebarStateKey: 'remote-project-id',
            name: 'Offline Remote Project',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              deviceName: 'Remote Device',
              deviceStatus: 'offline',
              workspacePath: '/srv/project-alpha',
              workspaceSource: 'remote',
              mapped: true,
              available: false,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const emptyRuntimeWork = createRuntimeWork({ projects: [], totalTasks: 0 })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(offlineRemoteRuntimeWork)
        .mockResolvedValue(emptyRuntimeWork),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([
          createDevice({ device_id: 'local-device', device_type: 'local' }),
          createDevice({
            device_id: 'remote-device',
            device_type: 'remote',
            is_default: false,
            status: 'offline',
          }),
        ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            device_id: 'remote-device',
            device_type: 'remote',
            is_default: false,
            status: 'offline',
          }),
        ]),
        listRuntimeWork: vi.fn().mockResolvedValue(emptyRuntimeWork),
      },
    })

    render(
      <WorkbenchProvider
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
        syncRemoteProjects={false}
      >
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(
        'Offline Remote Project'
      )
    )
    await userEvent.click(screen.getByText('remove runtime project'))

    await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'local-device',
      projectKey: 'remote-project-id',
      workspacePath: '/srv/project-alpha',
    })
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1)
  })

  test('keeps an offline remote project visible when the local index removal fails', async () => {
    const offlineRemoteRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: '/srv/project-alpha',
            sidebarStateKey: 'remote-project-id',
            name: 'Offline Remote Project',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              deviceStatus: 'offline',
              workspacePath: '/srv/project-alpha',
              workspaceSource: 'remote',
              available: false,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(offlineRemoteRuntimeWork),
      removeRuntimeWorkspace: vi.fn().mockResolvedValue({
        accepted: false,
        deviceId: 'local-device',
        workspacePath: '/srv/project-alpha',
        runtime: 'codex',
        error: 'Failed to write local Codex state',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([]),
        listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork({ projects: [] })),
      },
    })

    render(
      <WorkbenchProvider
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
        syncRemoteProjects={false}
      >
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(
        'Offline Remote Project'
      )
    )
    await userEvent.click(screen.getByText('remove runtime project'))

    await waitFor(() =>
      expect(screen.getByTestId('mutation-error')).toHaveTextContent(
        'Failed to write local Codex state'
      )
    )
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(1)
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledWith({
      deviceId: 'local-device',
      projectKey: 'remote-project-id',
      workspacePath: '/srv/project-alpha',
    })
    expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Offline Remote Project')
  })

  test.each([false, true])(
    'does not re-register a removed host with opaque local state %s while another project save waits in the same queue',
    async opaqueLocalState => {
      let holdRefresh = false
      const localRemoval = deferred<{ accepted: boolean }>()
      const delayedRefresh = deferred<RuntimeWorkListResponse>()
      const initialWork = qualifyLocalRuntimeWork(
        createRuntimeWork({
          projects: [7, 8].map(id => ({
            project: {
              id,
              key: opaqueLocalState && id === 7 ? 'mirror-7' : 'shared-key',
              sidebarStateKey: 'mirror-' + id,
              ownerDeviceId: 'alias-' + id,
              ownerProjectKey: opaqueLocalState && id === 7 ? undefined : 'shared-key',
              name: 'Project ' + id,
              source: 'remote_project',
              stateDeviceId: 'local-device',
              roots: [{ kind: 'local', path: '/srv/shared' }],
            },
            deviceWorkspaces: [
              {
                deviceId: 'remote-' + id,
                remoteHostId: 'alias-' + id,
                workspaceSource: 'remote',
                workspacePath: '/srv/shared',
                mapped: true,
                available: true,
                tasks: [],
              },
            ],
            totalTasks: 0,
          })),
          totalTasks: 0,
        }),
        { deviceId: 'local-device', runtimeInstanceId: 'local-runtime', provenance: 'local-ipc' }
      )
      let localWork = initialWork
      let ownerWork = initialWork
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi
          .fn()
          .mockImplementation((options?: { deviceId?: string }) =>
            options?.deviceId
              ? Promise.resolve(ownerWork)
              : holdRefresh
                ? delayedRefresh.promise
                : Promise.resolve(localWork)
          ),
        removeRuntimeWorkspace: vi
          .fn()
          .mockResolvedValueOnce({ accepted: true })
          .mockImplementationOnce(() => localRemoval.promise),
        upsertLocalRuntimeProject: vi
          .fn()
          .mockImplementation(async (data: RuntimeLocalProjectUpsertRequest) => {
            ownerWork = createRuntimeWork({
              projects: [
                {
                  project: {
                    key: data.projectKey,
                    name: data.name,
                    source: 'local_project',
                    stateDeviceId: data.deviceId,
                    roots: data.roots.map(path => ({ kind: 'local', path })),
                    aiSettings: data.aiSettings,
                    defaultProjectSpace: data.defaultProjectSpace,
                  },
                  deviceWorkspaces: [
                    {
                      deviceId: data.deviceId,
                      workspacePath: data.roots[0],
                      tasks: [],
                      available: true,
                    },
                  ],
                },
              ],
            })
            return { ...data, accepted: true }
          }),
      })
      const services = createWorkbenchServices({
        getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
        deviceApi: {
          listDevices: vi.fn().mockResolvedValue([
            createDevice({
              device_id: 'local-device',
              runtime_instance_id: 'local-runtime',
              device_type: 'local',
            }),
            ...(opaqueLocalState
              ? [
                  createDevice({
                    id: 99,
                    device_id: 'history-local-alias',
                    app_device_id: 'local-device',
                    runtime_instance_id: 'historical-runtime',
                    device_type: 'remote',
                    status: 'offline',
                    is_default: false,
                  }),
                ]
              : []),
            ...[7, 8].map(id =>
              createDevice({
                device_id: 'remote-' + id,
                socket_device_id: 'alias-' + id,
                device_type: 'remote',
                executor_version: '2.0.21',
                is_default: false,
              })
            ),
          ]),
        } as WorkbenchServices['deviceApi'],
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices: vi.fn().mockResolvedValue([
            ...[7, 8].map(id =>
              createDevice({
                device_id: 'remote-' + id,
                socket_device_id: 'alias-' + id,
                device_type: 'remote',
                executor_version: '2.0.21',
                is_default: false,
              })
            ),
            ...(opaqueLocalState
              ? [
                  createDevice({
                    id: 99,
                    device_id: 'history-local-alias',
                    app_device_id: 'local-device',
                    runtime_instance_id: 'historical-runtime',
                    device_type: 'remote',
                    status: 'offline',
                    is_default: false,
                  }),
                ]
              : []),
          ]),
          listRuntimeWork: vi.fn().mockResolvedValue(initialWork),
        },
      })
      let removePromise: Promise<unknown> | undefined
      let savePromise: Promise<unknown> | undefined
      function ConcurrentProjectMutationProbe() {
        const workbench = useWorkbench()
        return (
          <>
            <span data-testid="concurrent-projects">
              {workbench.state.runtimeWork?.projects.length ?? 0}
            </span>
            <button type="button" onClick={() => void workbench.refreshWorkLists()}>
              refresh replaced runtime
            </button>
            <button
              type="button"
              onClick={() => {
                holdRefresh = true
                removePromise = workbench.removeProject(7)
              }}
            >
              remove host A
            </button>
            <button
              type="button"
              onClick={() => {
                savePromise = workbench.updateLocalRuntimeProject({
                  deviceId: 'alias-8',
                  projectKey: 'shared-key',
                  name: 'Edited B',
                  roots: ['/srv/edited'],
                  defaultProjectSpace: null,
                  aiSettings: { instructions: 'New defaults' },
                })
                void savePromise.catch(() => undefined)
              }}
            >
              save host B
            </button>
          </>
        )
      }
      render(
        <WorkbenchProvider
          user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
          services={services}
          syncRemoteProjects={false}
        >
          <ConcurrentProjectMutationProbe />
        </WorkbenchProvider>
      )
      await waitFor(() => expect(screen.getByTestId('concurrent-projects')).toHaveTextContent('2'))
      await userEvent.click(screen.getByText('remove host A'))
      await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(2))
      await userEvent.click(screen.getByText('save host B'))
      await waitFor(() => expect(runtimeWorkApi.upsertLocalRuntimeProject).toHaveBeenCalledTimes(1))
      expect(runtimeWorkApi.syncRuntimeRemoteProjects).not.toHaveBeenCalled()
      await act(async () => {
        localRemoval.resolve({ accepted: true })
      })
      try {
        await waitFor(() =>
          expect(runtimeWorkApi.listRuntimeWork.mock.calls.length).toBeGreaterThan(1)
        )
        await waitFor(() =>
          expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)
        )
        expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledWith(
          {
            deviceId: 'local-device',
            projects: [
              expect.objectContaining({
                id: 'mirror-8',
                hostId: 'alias-8',
                projectKey: 'shared-key',
                label: 'Edited B',
                roots: ['/srv/edited'],
                aiSettings: { instructions: 'New defaults' },
              }),
            ],
          },
          {
            localSidebarIdentity: {
              deviceId: 'local-device',
              runtimeInstanceId: 'local-runtime',
              provenance: 'local-ipc',
            },
          }
        )
      } finally {
        await act(async () => {
          delayedRefresh.resolve({
            ...initialWork,
            projects: initialWork.projects.filter(work => work.project.id === 8),
          })
          await Promise.all([removePromise, savePromise])
        })
      }
      {
        const replacementIdentity = {
          deviceId: 'local-device',
          runtimeInstanceId: 'replacement-runtime',
          provenance: 'local-ipc' as const,
        }
        vi.mocked(services.getLocalRuntimeSidebarIdentity!).mockResolvedValue(replacementIdentity)
        const replacementWork = structuredClone(initialWork)
        if (opaqueLocalState) {
          replacementWork.projects = replacementWork.projects.filter(work => work.project.id === 8)
        }
        replacementWork.projects.find(work => work.project.id === 8)!.project.name = 'Replacement B'
        localWork = qualifyLocalRuntimeWork(replacementWork, replacementIdentity)
        holdRefresh = false
        vi.mocked(services.cloudBackgroundApi!.listRuntimeWork).mockResolvedValue(localWork)
        await userEvent.click(screen.getByText('refresh replaced runtime'))
        await waitFor(() =>
          expect(screen.getByTestId('concurrent-projects')).toHaveTextContent(
            opaqueLocalState ? '1' : '2'
          )
        )
        await userEvent.click(screen.getByText('save host B'))
        await act(async () => {
          await savePromise
        })
        expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2)
        expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenLastCalledWith(
          expect.objectContaining({
            projects: [expect.objectContaining({ id: 'mirror-8', label: 'Edited B' })],
          }),
          { localSidebarIdentity: replacementIdentity }
        )
      }
    }
  )

  test('does not hold the project mutation queue while a sync refresh is pending', async () => {
    const refresh = deferred<RuntimeWorkListResponse>()
    let synced = false
    const remoteRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: '/srv/project-alpha',
            sidebarStateKey: 'remote-project-id',
            name: 'Wegent',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              workspacePath: '/srv/project-alpha',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockImplementation(() => (synced ? refresh.promise : Promise.resolve(remoteRuntimeWork))),
      syncRuntimeRemoteProjects: vi.fn().mockImplementation(async () => {
        synced = true
        return { accepted: true, deviceId: 'local-device' }
      }),
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'local-device', device_type: 'local' }),
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
      } as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    services.cloudBackgroundApi = {
      listDevices: vi
        .fn()
        .mockResolvedValue([
          createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
        ]),
      listRuntimeWork: vi.fn().mockResolvedValue(remoteRuntimeWork),
    }
    const view = renderWorkbench(<RuntimeProjectMutationProbe />, services)
    try {
      await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(2))
      await userEvent.click(screen.getByText('remove runtime project'))
      await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(2))
      expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenNthCalledWith(2, {
        deviceId: 'local-device',
        projectKey: 'remote-project-id',
        workspacePath: '/srv/project-alpha',
      })
      await waitFor(() =>
        expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
      )
    } finally {
      view.unmount()
      await act(async () => refresh.resolve(createRuntimeWork({ projects: [], totalTasks: 0 })))
    }
  })

  test('renames and removes remote projects from both the remote executor and local Codex index', async () => {
    const initialRemoteProjectSync = deferred<{ accepted: boolean; deviceId: string }>()
    const remoteRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: '/srv/project-alpha',
            sidebarStateKey: 'remote-project-id',
            name: 'Wegent',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              deviceName: 'Remote Device',
              deviceStatus: 'online',
              workspacePath: '/srv/project-alpha',
              workspaceSource: 'remote',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(remoteRuntimeWork),
      syncRuntimeRemoteProjects: vi
        .fn()
        .mockImplementationOnce(() => initialRemoteProjectSync.promise)
        .mockResolvedValue({ accepted: true, deviceId: 'local-device' }),
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'local-device', device_type: 'local' }),
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
        listRuntimeWork: vi.fn().mockResolvedValue(remoteRuntimeWork),
      },
    })

    renderWorkbench(<RuntimeProjectMutationProbe />, services)

    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
    await userEvent.click(await screen.findByText('rename runtime project'))
    await waitFor(() => expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenNthCalledWith(1, {
      deviceId: 'remote-device',
      projectKey: '/srv/project-alpha',
      workspacePath: '/srv/project-alpha',
      name: 'Hello project',
    })
    await act(async () => {
      initialRemoteProjectSync.resolve({ accepted: true, deviceId: 'local-device' })
    })
    await waitFor(() => expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenNthCalledWith(1, {
      deviceId: 'remote-device',
      projectKey: '/srv/project-alpha',
      workspacePath: '/srv/project-alpha',
      name: 'Hello project',
    })
    expect(runtimeWorkApi.renameRuntimeWorkspace).toHaveBeenNthCalledWith(2, {
      deviceId: 'local-device',
      projectKey: 'remote-project-id',
      workspacePath: '/srv/project-alpha',
      name: 'Hello project',
    })

    await userEvent.click(screen.getByText('remove runtime project'))
    await waitFor(() => expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenNthCalledWith(1, {
      deviceId: 'remote-device',
      projectKey: '/srv/project-alpha',
      workspacePath: '/srv/project-alpha',
    })
    expect(runtimeWorkApi.removeRuntimeWorkspace).toHaveBeenNthCalledWith(2, {
      deviceId: 'local-device',
      projectKey: 'remote-project-id',
      workspacePath: '/srv/project-alpha',
    })
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent(/^$/)
    )
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Wegent')
    )
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)
  })

  test('does not sync remote projects from an inactive workspace tab', async () => {
    const remoteRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: {
            id: 7,
            key: '/srv/project-alpha',
            sidebarStateKey: 'remote-project-id',
            name: 'Wegent',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              workspacePath: '/srv/project-alpha',
              workspaceSource: 'remote',
              mapped: true,
              available: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      totalTasks: 0,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(remoteRuntimeWork),
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'local-device', device_type: 'local' }),
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    render(
      <WorkbenchProvider
        user={{ id: 1, user_name: 'alice', email: 'a@b.c' }}
        services={services}
        syncRemoteProjects={false}
      >
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalled())
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).not.toHaveBeenCalled()
  })

  test('keeps completed remote project sync across tab activation and syncs changed data', async () => {
    let currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'local-device', device_type: 'local' }),
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
        listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
      },
    })
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const provider = (active: boolean) => (
      <WorkbenchProvider user={user} services={services} syncRemoteProjects={active}>
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    const view = render(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })

    view.rerender(provider(false))
    view.rerender(provider(true))
    await act(async () => {
      await Promise.resolve()
    })
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)

    view.rerender(provider(false))
    currentWork = createRemoteProjectRuntimeWork('Beta')
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Beta')
    )
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)

    view.rerender(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenLastCalledWith(
      {
        deviceId: 'local-device',
        projects: [
          {
            id: 'remote-project-id',
            hostId: 'remote-device',
            remotePath: '/srv/project-alpha',
            label: 'Beta',
            projectKey: '/srv/project-alpha',
            roots: ['/srv/project-alpha'],
            aiSettings: null,
            defaultProjectSpace: null,
          },
        ],
      },
      {
        localSidebarIdentity: {
          deviceId: 'local-device',
          runtimeInstanceId: 'local-runtime',
          provenance: 'local-ipc',
        },
      }
    )
  })

  test('retries a queued remote project sync canceled while the tab is inactive', async () => {
    const initialSync = deferred<{ accepted: boolean; deviceId: string }>()
    let currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
      syncRuntimeRemoteProjects: vi
        .fn()
        .mockImplementationOnce(() => initialSync.promise)
        .mockResolvedValue({ accepted: true, deviceId: 'local-device' }),
    })
    const services = createWorkbenchServices({
      getLocalRuntimeSidebarIdentity: createLocalSidebarIdentityMock(),
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'local-device', device_type: 'local' }),
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'remote-device', device_type: 'remote', is_default: false }),
          ]),
        listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
      },
    })
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const provider = (active: boolean) => (
      <WorkbenchProvider user={user} services={services} syncRemoteProjects={active}>
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    const view = render(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))

    currentWork = createRemoteProjectRuntimeWork('Beta')
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Beta')
    )
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)

    view.rerender(provider(false))
    await act(async () => {
      initialSync.resolve({ accepted: true, deviceId: 'local-device' })
    })
    view.rerender(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenLastCalledWith(
      {
        deviceId: 'local-device',
        projects: [
          {
            id: 'remote-project-id',
            hostId: 'remote-device',
            remotePath: '/srv/project-alpha',
            label: 'Beta',
            projectKey: '/srv/project-alpha',
            roots: ['/srv/project-alpha'],
            aiSettings: null,
            defaultProjectSpace: null,
          },
        ],
      },
      {
        localSidebarIdentity: {
          deviceId: 'local-device',
          runtimeInstanceId: 'local-runtime',
          provenance: 'local-ipc',
        },
      }
    )
  })

  test('revokes a queued background mirror when the local IPC runtime is replaced', async () => {
    const initialSync = deferred<{ accepted: boolean; deviceId: string }>()
    let currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
      syncRuntimeRemoteProjects: vi.fn().mockReturnValue(initialSync.promise),
    })
    const services = createRemoteProjectSyncServices(runtimeWorkApi, () => currentWork)
    const readIdentity = vi.fn().mockResolvedValue({
      deviceId: 'local-device',
      runtimeInstanceId: 'old-runtime',
      provenance: 'local-ipc',
    })
    services.getLocalRuntimeSidebarIdentity = readIdentity
    renderWorkbench(<RuntimeProjectMutationProbe />, services)
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
    currentWork = createRemoteProjectRuntimeWork('Beta')
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() => expect(readIdentity.mock.calls.length).toBeGreaterThanOrEqual(3))
    readIdentity.mockResolvedValue({
      deviceId: 'local-device',
      runtimeInstanceId: 'replacement-runtime',
      provenance: 'local-ipc',
    })
    await act(async () => initialSync.resolve({ accepted: true, deviceId: 'local-device' }))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-error')).toHaveTextContent(
        'local-sidebar-runtime-changed'
      )
    )
    expect(runtimeWorkApi.syncRuntimeRemoteProjects.mock.calls).not.toContainEqual([
      expect.objectContaining({ projects: [expect.objectContaining({ label: 'Beta' })] }),
      {
        localSidebarIdentity: {
          deviceId: 'local-device',
          runtimeInstanceId: 'old-runtime',
          provenance: 'local-ipc',
        },
      },
    ])
  })

  test('does not cache a rejected remote project sync response as completed', async () => {
    const currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(currentWork),
      syncRuntimeRemoteProjects: vi
        .fn()
        .mockResolvedValueOnce({
          accepted: false,
          deviceId: 'local-device',
          error: 'Remote project sync rejected',
        })
        .mockResolvedValue({ accepted: true, deviceId: 'local-device' }),
    })
    const services = createRemoteProjectSyncServices(runtimeWorkApi, () => currentWork)
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const provider = (active: boolean) => (
      <WorkbenchProvider user={user} services={services} syncRemoteProjects={active}>
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    const view = render(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })

    view.rerender(provider(false))
    view.rerender(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2))
  })

  test('retries a failed in-flight sync once after tab reactivation', async () => {
    const initialSync = deferred<{ accepted: boolean; deviceId: string }>()
    const currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(currentWork),
      syncRuntimeRemoteProjects: vi
        .fn()
        .mockImplementationOnce(() => initialSync.promise)
        .mockResolvedValue({ accepted: false, deviceId: 'local-device' }),
    })
    const services = createRemoteProjectSyncServices(runtimeWorkApi, () => currentWork)
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const provider = (active: boolean) => (
      <WorkbenchProvider user={user} services={services} syncRemoteProjects={active}>
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )

    const view = render(provider(true))
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))
    view.rerender(provider(false))
    view.rerender(provider(true))
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)

    await act(async () => {
      initialSync.reject(new Error('Remote project sync failed'))
    })
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2))
    await act(async () => {
      await Promise.resolve()
    })
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2)
  })

  test('does not let an older failed sync cancel a newer sync of the same signature', async () => {
    const initialSync = deferred<{ accepted: boolean; deviceId: string }>()
    let currentWork = createRemoteProjectRuntimeWork('Alpha')
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(async () => currentWork),
      syncRuntimeRemoteProjects: vi
        .fn()
        .mockImplementationOnce(() => initialSync.promise)
        .mockResolvedValue({ accepted: true, deviceId: 'local-device' }),
    })
    const services = createRemoteProjectSyncServices(runtimeWorkApi, () => currentWork)

    render(
      <WorkbenchProvider user={{ id: 1, user_name: 'alice', email: 'a@b.c' }} services={services}>
        <RuntimeProjectMutationProbe />
      </WorkbenchProvider>
    )
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1))

    currentWork = createRemoteProjectRuntimeWork('Beta')
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Beta')
    )
    currentWork = createRemoteProjectRuntimeWork('Alpha')
    await userEvent.click(screen.getByText('refresh runtime projects'))
    await waitFor(() =>
      expect(screen.getByTestId('mutation-project-order')).toHaveTextContent('Alpha')
    )
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(1)

    await act(async () => {
      initialSync.reject(new Error('Older remote project sync failed'))
    })
    await waitFor(() => expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.syncRuntimeRemoteProjects).toHaveBeenLastCalledWith(
      {
        deviceId: 'local-device',
        projects: [
          {
            id: 'remote-project-id',
            hostId: 'remote-device',
            remotePath: '/srv/project-alpha',
            label: 'Alpha',
            projectKey: '/srv/project-alpha',
            roots: ['/srv/project-alpha'],
            aiSettings: null,
            defaultProjectSpace: null,
          },
        ],
      },
      {
        localSidebarIdentity: {
          deviceId: 'local-device',
          runtimeInstanceId: 'local-runtime',
          provenance: 'local-ipc',
        },
      }
    )
  })

  test('archives a worktree task with executor-owned snapshot cleanup', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 92,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  workspaceKind: 'worktree',
                  worktreeId: '9',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-worktree',
                      workspacePath: '/workspace/worktrees/9/project-alpha',
                      workspaceKind: 'worktree',
                      worktreeId: '9',
                      title: 'Worktree task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          totalTasks: 1,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })
    const archivedAddress = {
      deviceId: 'device-1',
      taskId: 'runtime-worktree',
      workspacePath: '/workspace/worktrees/9/project-alpha',
    }
    applyRuntimeConversationAction(archivedAddress, {
      type: 'user_added',
      message: {
        id: 'cached-assistant',
        role: 'user',
        content: 'cached archived transcript',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    })

    renderWorkbench(<ArchiveRuntimeTaskProbe />, services)

    await waitFor(() => expect(screen.getByText('archive worktree task')).toBeInTheDocument())
    await userEvent.click(screen.getByText('archive worktree task'))

    await waitFor(() => expect(screen.getByTestId('archive-result')).toHaveTextContent('archived'))
    expect(screen.getByTestId('workbench-error')).toHaveTextContent('')
    expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1)
    expect(getRuntimeConversationMessages(archivedAddress)).toEqual([])
    expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledWith({
      deviceId: 'device-1',
      taskId: 'runtime-worktree',
      workspacePath: '/workspace/worktrees/9/project-alpha',
      cleanupWorktree: true,
    })
    expect(runtimeWorkApi.deleteWorktree).not.toHaveBeenCalled()
  })

  test('keeps a newly opened task selected when a different task finishes archiving', async () => {
    const archiveRequest = deferred<{
      accepted: boolean
      taskId: string
      workspacePath: string
      runtime: 'codex'
    }>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork()),
      archiveConversation: vi.fn().mockReturnValue(archiveRequest.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ArchiveRuntimeTaskProbe />, services)

    await waitFor(() => expect(screen.getByText('archive worktree task')).toBeInTheDocument())
    await userEvent.click(screen.getByText('archive worktree task'))
    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByText('open runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task')).toHaveTextContent('runtime-b')
    )

    await act(async () => {
      archiveRequest.resolve({
        accepted: true,
        taskId: 'runtime-worktree',
        workspacePath: '/workspace/worktrees/9/project-alpha',
        runtime: 'codex',
      })
      await archiveRequest.promise
    })

    expect(screen.getByTestId('current-runtime-task')).toHaveTextContent('runtime-b')
  })

  test('preserves a newer non-task route when the current task finishes archiving', async () => {
    const archiveRequest = deferred<{
      accepted: boolean
      taskId: string
      workspacePath: string
      runtime: 'codex'
    }>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(createRuntimeWork()),
      archiveConversation: vi.fn().mockReturnValue(archiveRequest.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ArchiveRuntimeTaskProbe />, services)

    await waitFor(() => expect(screen.getByText('open archive target')).toBeInTheDocument())
    await userEvent.click(screen.getByText('open archive target'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task')).toHaveTextContent('runtime-worktree')
    )
    await userEvent.click(screen.getByText('archive worktree task'))
    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))

    window.history.pushState({}, '', '/settings/archived-conversations')
    window.dispatchEvent(new PopStateEvent('popstate'))

    await act(async () => {
      archiveRequest.resolve({
        accepted: true,
        taskId: 'runtime-worktree',
        workspacePath: '/workspace/worktrees/9/project-alpha',
        runtime: 'codex',
      })
      await archiveRequest.promise
    })

    await waitFor(() => expect(screen.getByTestId('current-runtime-task')).toHaveTextContent(''))
    expect(window.location.pathname).toBe('/settings/archived-conversations')
  })

  test('retains accepted archive state and reports executor cleanup failure', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      archiveConversation: vi.fn().mockResolvedValue({
        accepted: true,
        taskId: 'runtime-worktree',
        cleanupError: 'Snapshot storage unavailable',
      }),
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 92,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/worktrees/9/project-alpha',
                  workspaceKind: 'worktree',
                  worktreeId: '9',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-worktree',
                      workspacePath: '/workspace/worktrees/9/project-alpha',
                      workspaceKind: 'worktree',
                      worktreeId: '9',
                      title: 'Worktree task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          totalTasks: 1,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ArchiveRuntimeTaskProbe />, services)

    await waitFor(() => expect(screen.getByText('archive worktree task')).toBeInTheDocument())
    await userEvent.click(screen.getByText('archive worktree task'))

    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('archive-result')).toHaveTextContent('archived'))
    expect(screen.getByTestId('workbench-error')).toHaveTextContent(
      i18n.t('workbench.archive_runtime_task_remove_failed')
    )
    expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledWith({
      deviceId: 'device-1',
      taskId: 'runtime-worktree',
      workspacePath: '/workspace/worktrees/9/project-alpha',
      cleanupWorktree: true,
    })
    expect(runtimeWorkApi.deleteWorktree).not.toHaveBeenCalled()
  })

  test('archives project conversations without a dirty-worktree prompt', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, key: 'project:7', name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 92,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/worktrees/9/project-alpha',
                  workspaceKind: 'worktree',
                  worktreeId: '9',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-worktree',
                      workspacePath: '/workspace/worktrees/9/project-alpha',
                      workspaceKind: 'worktree',
                      worktreeId: '9',
                      title: 'Worktree task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
            {
              project: { key: 'remote-project-key', name: 'Remote project' },
              deviceWorkspaces: [
                {
                  deviceId: 'remote-device',
                  deviceName: 'Remote device',
                  deviceStatus: 'online',
                  workspacePath: '/srv/remote-project',
                  available: true,
                  tasks: [
                    {
                      taskId: 'remote-project-task',
                      workspacePath: '/srv/remote-project',
                      title: 'Remote project task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
          totalTasks: 2,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ArchiveProjectConversationsProbe />, services)

    await waitFor(() =>
      expect(screen.getByText('archive project conversations')).toBeInTheDocument()
    )
    await userEvent.click(screen.getByText('archive project conversations'))

    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(2))
    expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/worktrees/9/project-alpha',
      taskId: 'runtime-worktree',
      cleanupWorktree: true,
    })
    expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledWith({
      deviceId: 'remote-device',
      workspacePath: '/srv/remote-project',
      taskId: 'remote-project-task',
      cleanupWorktree: true,
    })
    expect(runtimeWorkApi.archiveProjectConversations).not.toHaveBeenCalled()
    expect(runtimeWorkApi.deleteWorktree).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('archive-result')).toHaveTextContent('archived'))
  })

  test('archives a remote task locally without triggering a cloud sync', async () => {
    const remoteRuntimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'remote-project', name: 'Remote Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '10.201.3.200',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/srv/Wegent',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              tasks: [
                {
                  taskId: 'remote-task',
                  workspacePath: '/srv/Wegent',
                  title: 'Remote task',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const postArchiveCloudWork = deferred<RuntimeWorkListResponse>()
    const cloudListRuntimeWork = vi
      .fn()
      .mockResolvedValueOnce(remoteRuntimeWork)
      .mockReturnValue(postArchiveCloudWork.promise)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            id: 2,
            device_id: 'remote-device',
            name: '10.201.3.200',
            status: 'online',
            is_default: false,
            device_type: 'remote',
          }),
        ]),
        listRuntimeWork: cloudListRuntimeWork,
      },
    })

    renderWorkbench(<ArchiveRemoteRuntimeTaskProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('archive-remote-task-titles')).toHaveTextContent('Remote task')
    )
    await userEvent.click(screen.getByText('archive remote task'))

    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('archive-remote-task-titles')).toHaveTextContent('')
    expect(cloudListRuntimeWork).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByText('refresh work lists'))
    await waitFor(() => expect(cloudListRuntimeWork).toHaveBeenCalledTimes(2))
    postArchiveCloudWork.resolve({ projects: [], chats: [], totalTasks: 0 })
    await waitFor(() =>
      expect(screen.getByTestId('archive-remote-task-titles')).toHaveTextContent('')
    )
  })

  test('keeps an archived remote task hidden when the local list refresh fails', async () => {
    const remoteRuntimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'remote-project', name: 'Remote Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '10.201.3.200',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/srv/Wegent',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              tasks: [
                {
                  taskId: 'remote-task',
                  workspacePath: '/srv/Wegent',
                  title: 'Remote task',
                  runtime: 'codex',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockRejectedValue(new Error('local list unavailable')),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi.fn().mockResolvedValue([
          createDevice({
            id: 2,
            device_id: 'remote-device',
            name: '10.201.3.200',
            status: 'online',
            is_default: false,
            device_type: 'remote',
          }),
        ]),
        listRuntimeWork: vi.fn().mockResolvedValue(remoteRuntimeWork),
      },
    })

    renderWorkbench(<ArchiveRemoteRuntimeTaskProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('archive-remote-task-titles')).toHaveTextContent('Remote task')
    )
    runtimeWorkApi.listRuntimeWork.mockClear()
    await userEvent.click(screen.getByText('archive remote task'))

    await waitFor(() => expect(runtimeWorkApi.archiveConversation).toHaveBeenCalledTimes(1))
    expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(screen.getByTestId('archive-remote-task-titles')).toHaveTextContent('')
    )
  })

  test('renders streaming runtime task chunks when the socket connects after chat start', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const transcript = deferred<RuntimeTranscriptResponse>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      createRuntimeTask: vi.fn(async request => ({
        accepted: true,
        deviceId: request.deviceId,
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        runtime: 'codex',
      })),
      getRuntimeTranscript: vi.fn().mockReturnValue(transcript.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() => expect(screen.getByText('select project')).toBeInTheDocument())
    await userEvent.click(screen.getByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))

    await waitFor(() => expect(runtimeWorkApi.createRuntimeTask).toHaveBeenCalledTimes(1))
    const request = runtimeWorkApi.createRuntimeTask.mock.calls[0][0]
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        `device-1:${request.taskId}`
      )
    )
    await waitFor(() => expect(streamHandlers.onChatChunk).toBeDefined())

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: request.taskId,
        subtaskId: '102',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
      streamHandlers.onChatChunk?.({
        taskId: request.taskId,
        subtaskId: '102',
        itemId: 'assistant-streamed-answer',
        content: 'streamed answer',
        offset: 0,
        deviceId: 'device-1',
      })
    })

    expect(screen.getByTestId('message-roles')).toHaveTextContent('user:修复 CI')
    await waitFor(() =>
      expect(screen.getByTestId('message-roles')).toHaveTextContent('assistant:streamed answer')
    )

    await act(async () => {
      transcript.resolve({
        taskId: request.taskId,
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'user-1', role: 'user', content: '修复 CI' },
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'streamed answer',
            subtaskId: '102',
          },
        ],
      })
      await transcript.promise
    })

    await waitFor(() =>
      expect(screen.getByTestId('message-roles')).toHaveTextContent('assistant:streamed answer')
    )
  })

  test('restores a runtime task from the URL with transcript blocks', async () => {
    window.history.pushState({}, '', '/runtime-tasks?deviceId=device-1&taskId=runtime-restored')
    const getRuntimeTranscript = vi.fn().mockResolvedValue({
      taskId: 'runtime-restored',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
      messages: [
        { id: 'user-1', role: 'user', content: '恢复的问题' },
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '恢复的回答',
          subtaskId: 901,
          fileChanges: {
            version: 1,
            status: 'active',
            artifact_id: 'turn-901',
            device_id: 'device-1',
            workspace_path: '/workspace/project-alpha',
            file_count: 1,
            additions: 4,
            deletions: 2,
            files: [
              {
                path: 'src/runtime.ts',
                change_type: 'modified',
                additions: 4,
                deletions: 2,
                binary: false,
              },
            ],
            reverted_at: null,
          },
          blocks: [
            {
              id: 'thinking-901',
              type: 'thinking',
              content: '读取历史记录',
              status: 'done',
              timestamp: 1770000000,
            },
            {
              id: 'call-901',
              type: 'tool',
              tool_name: 'exec_command',
              tool_input: { cmd: 'pwd' },
              tool_output: '/workspace/project-alpha',
              status: 'done',
              timestamp: 1770000001000,
            },
            {
              id: 'text-901',
              type: 'text',
              content: '处理完成',
              status: 'done',
              timestamp: 1770000002000,
            },
          ],
        },
      ],
    } satisfies RuntimeTranscriptResponse)
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeTranscript })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-restored'
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('恢复的问题')
    )
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent(
      'thinking:读取历史记录:done'
    )
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent('tool:exec_command:done')
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent('text:处理完成:done')
    expect(screen.getByTestId('runtime-open-file-changes')).toHaveTextContent('src/runtime.ts')
    expect(getRuntimeTranscript).toHaveBeenCalledWith(
      {
        deviceId: 'device-1',
        taskId: 'runtime-restored',
        workspacePath: '/workspace/project-alpha',
        limit: 5,
      },
      { signal: expect.any(AbortSignal) }
    )
  })

  test('continues a failed conversation in a new turn when the failed subtask is reused', async () => {
    window.history.pushState({}, '', '/runtime-tasks?deviceId=device-1&taskId=runtime-restored')
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-restored',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-restored',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          {
            id: 'user-old',
            role: 'user',
            content: '旧问题',
            status: 'done',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'assistant-old',
            role: 'assistant',
            content: '旧回答',
            status: 'done',
            subtaskId: 'reused-subtask',
            createdAt: '2026-01-01T00:00:01.000Z',
          },
        ],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-restored'
      )
    )
    await waitFor(() => expect(screen.getByTestId('message-roles')).toHaveTextContent('旧回答'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('send'))
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))

    await act(async () => {
      streamHandlers.onChatError?.({
        taskId: 'runtime-restored',
        subtaskId: 'reused-subtask',
        deviceId: 'device-1',
        error: 'codex app-server exited',
      })
    })
    await userEvent.click(await screen.findByTestId('assistant-error-retry'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('assistant-error-card')).toBeInTheDocument()
    expect(screen.getAllByTestId('message-user').at(-1)).toHaveTextContent('继续')
    expect(sendRuntimeMessage.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        address: expect.objectContaining({ taskId: 'runtime-restored' }),
        message: RUNTIME_RETRY_CONTINUATION_PROMPT,
        clientUserMessageId: expect.stringMatching(/^runtime-retry-continuation-/),
      })
    )
    expect(sendRuntimeMessage.mock.calls[1][0]).not.toHaveProperty('retrySourceTurnId')
  })

  test('loads older runtime transcript messages before the current page', async () => {
    const getRuntimeTranscript = vi.fn(request => {
      if (request.beforeCursor === 'opaque-older-page') {
        return Promise.resolve({
          taskId: 'runtime-a',
          workspacePath: '/workspace/project-alpha',
          runtime: 'codex',
          messages: [
            {
              id: 'runtime-a:user:o20',
              role: 'user',
              content: 'older message',
              messageIndex: 20,
            },
          ],
          hasMoreBefore: false,
          beforeCursor: null,
        } satisfies RuntimeTranscriptResponse)
      }
      return Promise.resolve({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          {
            id: 'runtime-a:user:o120',
            role: 'user',
            content: 'recent message',
            messageIndex: 120,
          },
        ],
        hasMoreBefore: true,
        beforeCursor: 'opaque-older-page',
      } satisfies RuntimeTranscriptResponse)
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeTranscript })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('recent message')
    )
    expect(screen.getByTestId('runtime-transcript-has-more')).toHaveTextContent('more')

    await userEvent.click(screen.getByText('load older'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent(
        'older message|recent message'
      )
    )
    expect(getRuntimeTranscript).toHaveBeenLastCalledWith(
      {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
        limit: 5,
        beforeCursor: 'opaque-older-page',
      },
      { signal: expect.any(AbortSignal) }
    )
    expect(screen.getByTestId('runtime-transcript-has-more')).toHaveTextContent('done')
  })

  test('reviews runtime transcript file changes through device command and reverts through runtime API', async () => {
    window.history.pushState({}, '', '/runtime-tasks?deviceId=device-1&taskId=runtime-restored')
    const fileChanges = createTurnFileChanges()
    const getRuntimeTranscript = vi.fn().mockResolvedValue({
      taskId: 'runtime-restored',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
      messages: [
        { id: 'user-1', role: 'user', content: '修复搜索' },
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '已修复',
          subtaskId: '902',
          fileChanges,
        },
      ],
    } satisfies RuntimeTranscriptResponse)
    const executeCommand = vi.fn().mockResolvedValueOnce({
      success: true,
      stdout: { success: true, diff: 'diff --git a/file b/file' },
      stderr: '',
    })
    const revertRuntimeFileChanges = vi.fn().mockResolvedValue({
      fileChanges: {
        ...fileChanges,
        status: 'reverted',
        reverted_at: '2026-06-05T00:00:00.000Z',
      },
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        getRuntimeTranscript,
        revertRuntimeFileChanges,
      }) as WorkbenchServices['runtimeWorkApi'],
      deviceApi: {
        executeCommand,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-file-changes')).toHaveTextContent('1:6:4')
    )
    await userEvent.click(screen.getByText('review runtime file changes'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-file-changes-diff')).toHaveTextContent(
        'diff --git a/file b/file'
      )
    )
    expect(executeCommand).toHaveBeenCalledWith('device-1', {
      command_key: 'turn_file_changes_review',
      path: fileChanges.workspace_path,
      args: [fileChanges.artifact_id],
      timeout_seconds: 30,
      max_output_bytes: 5 * 1024 * 1024,
    })

    await userEvent.click(screen.getByText('revert runtime file changes'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-file-changes-status')).toHaveTextContent('reverted')
    )
    expect(revertRuntimeFileChanges).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        taskId: 'runtime-restored',
        workspacePath: '/workspace/project-alpha',
      },
      fileChanges: expect.objectContaining(fileChanges),
    })
    expect(screen.getByTestId('runtime-open-file-changes')).toHaveTextContent('1:6:4')
  })

  test('reviews runtime file changes from the provided summary when messages are stale', async () => {
    window.history.pushState({}, '', '/runtime-tasks?deviceId=device-1&taskId=runtime-restored')
    const fileChanges = createTurnFileChanges()
    const getRuntimeTranscript = vi.fn().mockResolvedValue({
      taskId: 'runtime-restored',
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex',
      messages: [
        { id: 'user-1', role: 'user', content: '修复搜索' },
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '已修复',
          subtaskId: '902',
          fileChanges,
        },
      ],
    } satisfies RuntimeTranscriptResponse)
    const executeCommand = vi.fn().mockResolvedValueOnce({
      success: true,
      stdout: { success: true, diff: 'diff --git a/stale b/stale' },
      stderr: '',
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        getRuntimeTranscript,
      }) as WorkbenchServices['runtimeWorkApi'],
      deviceApi: {
        executeCommand,
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-file-changes')).toHaveTextContent('1:6:4')
    )
    await userEvent.click(screen.getByText('review runtime file changes from stale messages'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-file-changes-diff')).toHaveTextContent(
        'diff --git a/stale b/stale'
      )
    )

    expect(executeCommand).toHaveBeenCalledWith('device-1', {
      command_key: 'turn_file_changes_review',
      path: fileChanges.workspace_path,
      args: [fileChanges.artifact_id],
      timeout_seconds: 30,
      max_output_bytes: 5 * 1024 * 1024,
    })
  })

  test('ignores an older transcript page that finishes after switching tasks', async () => {
    const runtimeBOlderTranscript = deferred<RuntimeTranscriptResponse>()
    const getRuntimeTranscript = vi.fn((request: RuntimeTranscriptRequest) => {
      if (request.taskId === 'runtime-a') {
        return Promise.resolve({
          taskId: 'runtime-a',
          workspacePath: '/workspace/project-alpha',
          runtime: 'claude_code',
          messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'message a' }],
          hasMoreBefore: false,
          beforeCursor: null,
        } satisfies RuntimeTranscriptResponse)
      }
      if (request.beforeCursor === 'runtime-b-older') {
        return runtimeBOlderTranscript.promise
      }
      return Promise.resolve({
        taskId: 'runtime-b',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-b:user:2', role: 'user', content: 'recent message b' }],
        hasMoreBefore: true,
        beforeCursor: 'runtime-b-older',
      } satisfies RuntimeTranscriptResponse)
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeTranscript })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('recent message b')
    )

    await userEvent.click(screen.getByText('load older'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-transcript-loading-more')).toHaveTextContent('loading')
    )

    await userEvent.click(screen.getByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('message a')
    )
    expect(screen.getByTestId('runtime-transcript-loading-more')).toHaveTextContent('idle')

    await act(async () => {
      runtimeBOlderTranscript.resolve({
        taskId: 'runtime-b',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-b:user:1', role: 'user', content: 'older message b' }],
        hasMoreBefore: false,
        beforeCursor: null,
      })
      await runtimeBOlderTranscript.promise
    })

    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
      'device-1:runtime-a'
    )
    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('message a')
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('message b')
    expect(screen.getByTestId('runtime-transcript-loading-more')).toHaveTextContent('idle')
  })

  test('does not create a pane-scoped stream subscription when the same task is rebuilt', async () => {
    const globalCleanup = vi.fn()
    const subscribe = vi.fn((handlers: ChatStreamHandlers) =>
      handlers.scope ? vi.fn() : globalCleanup
    )
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'message a' }],
      } satisfies RuntimeTranscriptResponse),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    render(
      <WorkbenchProvider user={{ id: 1, user_name: 'alice', email: 'a@b.c' }} services={services}>
        <RuntimePaneSessionIdentityProbe />
      </WorkbenchProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('runtime-session-messages')).toHaveTextContent('message a')
    )
    const paneSubscribeCount = () =>
      subscribe.mock.calls.filter(([handlers]) => handlers.scope?.taskId === 'runtime-a').length
    const globalSubscribeCount = () =>
      subscribe.mock.calls.filter(([handlers]) => hasRuntimeStreamHandler(handlers)).length
    await waitFor(() => expect(globalSubscribeCount()).toBe(1))
    expect(paneSubscribeCount()).toBe(0)

    await userEvent.click(screen.getByText('rebuild same runtime address'))

    expect(globalSubscribeCount()).toBe(1)
    expect(paneSubscribeCount()).toBe(0)
  })

  test('presents a finished conversation when an inactive pane becomes visible again', async () => {
    const address = {
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    }
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'loaded transcript' }],
      } satisfies RuntimeTranscriptResponse),
    })
    renderWorkbench(
      <RuntimePaneSessionIdentityProbe />,
      createWorkbenchServices({ runtimeWorkApi })
    )
    const messages = screen.getByTestId('runtime-session-messages')
    await waitFor(() => expect(messages).toHaveTextContent('loaded transcript'))
    const toggle = screen.getByRole('button', { name: 'toggle pane presentation' })
    await userEvent.click(toggle)
    act(() => {
      applyRuntimeConversationAction(address, {
        type: 'assistant_started',
        taskId: address.taskId,
        subtaskId: 'background-turn',
      })
      applyRuntimeConversationAction(address, {
        type: 'assistant_done',
        subtaskId: 'background-turn',
        itemId: 'background-content',
        content: 'finished in another tab',
      })
    })
    expect(
      getRuntimeConversationMessages(address).some(
        message => message.content === 'finished in another tab'
      )
    ).toBe(true)
    expect(messages).not.toHaveTextContent('finished in another tab')
    await userEvent.click(toggle)
    expect(messages).toHaveTextContent('finished in another tab')
  })

  test('defers hidden stream text while publishing interaction requests and completed turns', async () => {
    const address = {
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    }
    let notifyWindowActivity: (activity: unknown) => void = () => undefined
    const previousLifecycle = window.weworkElectronLifecycle
    window.weworkElectronLifecycle = {
      ...previousLifecycle,
      onSystemResume: () => () => undefined,
      getWorkbenchActivity: async () => 'foreground',
      onWorkbenchActivityChanged: listener => {
        notifyWindowActivity = listener
        return () => {
          notifyWindowActivity = () => undefined
        }
      },
    }
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'loaded transcript' }],
      } satisfies RuntimeTranscriptResponse),
    })
    const { unmount } = renderWorkbench(
      <RuntimePaneSessionIdentityProbe />,
      createWorkbenchServices({ runtimeWorkApi })
    )
    try {
      const messages = screen.getByTestId('runtime-session-messages')
      const turnStatuses = screen.getByTestId('runtime-session-turn-statuses')
      const requests = screen.getByTestId('runtime-session-requests')
      await waitFor(() => expect(messages).toHaveTextContent('loaded transcript'))
      act(() => {
        applyRuntimeConversationAction(address, {
          type: 'assistant_started',
          taskId: address.taskId,
          subtaskId: 'hidden-turn',
        })
        notifyWindowActivity('hidden')
      })
      act(() => {
        applyRuntimeConversationAction(address, {
          type: 'assistant_chunk',
          subtaskId: 'hidden-turn',
          itemId: 'hidden-content',
          content: 'hidden stream progress',
        })
      })
      expect(
        getRuntimeConversationMessages(address)
          .map(message => message.content)
          .join('|')
      ).toContain('hidden stream progress')
      await userEvent.click(screen.getByText('publish a pane error'))
      expect(screen.getByTestId('runtime-session-error')).toHaveTextContent('local pane event')
      expect(messages).not.toHaveTextContent('hidden stream progress')
      act(() => notifyWindowActivity('foreground'))
      expect(messages).toHaveTextContent('hidden stream progress')
      act(() => {
        notifyWindowActivity('hidden')
        applyRuntimeConversationAction(address, {
          type: 'assistant_started',
          taskId: address.taskId,
          subtaskId: 'overlapping-turn',
        })
        applyRuntimeConversationAction(address, {
          type: 'assistant_chunk',
          subtaskId: 'hidden-turn',
          itemId: 'hidden-content',
          content: ' with terminal content',
        })
        applyRuntimeConversationAction(address, {
          type: 'assistant_chunk',
          subtaskId: 'overlapping-turn',
          itemId: 'overlapping-content',
          content: 'overlapping stream progress',
        })
        applyRuntimeConversationAction(address, {
          type: 'block_created',
          subtaskId: 'overlapping-turn',
          block: {
            id: 'hidden-question',
            type: 'tool',
            toolName: 'request_user_input',
            subtaskId: 'overlapping-turn',
            status: 'pending',
            createdAt: Date.now(),
            renderPayload: {
              kind: 'request_user_input',
              request_id: 42,
              questions: [{ id: 'choice', question: 'Continue execution?' }],
            },
          },
        })
      })
      expect(requests).toHaveTextContent('hidden-question:pending')
      expect(messages).toHaveTextContent('hidden stream progress')
      expect(messages).not.toHaveTextContent('with terminal content')
      expect(messages).not.toHaveTextContent('overlapping stream progress')
      act(() => {
        applyRuntimeConversationAction(address, {
          type: 'block_updated',
          subtaskId: 'overlapping-turn',
          blockId: 'hidden-question',
          updates: { status: 'done' },
        })
      })
      expect(requests).toHaveTextContent('hidden-question:done')
      act(() => {
        applyRuntimeConversationAction(address, {
          type: 'assistant_done',
          subtaskId: 'hidden-turn',
        })
      })
      expect(turnStatuses).toHaveTextContent('hidden-turn:done')
      expect(turnStatuses).toHaveTextContent('overlapping-turn:streaming')
      expect(messages).toHaveTextContent('hidden stream progress with terminal content')
      expect(messages).not.toHaveTextContent('overlapping stream progress')
      act(() => notifyWindowActivity('foreground'))
      expect(messages).toHaveTextContent('overlapping stream progress')
    } finally {
      unmount()
      window.weworkElectronLifecycle = previousLifecycle
    }
  })

  test('clears the task plan progress when starting a new chat', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const services = createWorkbenchServices({
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })
    renderWorkbench(<RuntimePlanScopeProbe />, services)

    await userEvent.click(await screen.findByText('open runtime plan scope'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-plan-scope-task')).toHaveTextContent('runtime-plan-scope')
    )

    await act(async () => {
      streamHandlers.onRuntimePlanUpdated?.({
        taskId: 'runtime-plan-scope',
        deviceId: 'device-1',
        plan: [{ step: 'Implement the fix', status: 'inProgress' }],
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-plan-progress-button')).toBeInTheDocument()
    )

    await userEvent.click(screen.getByText('start new plan scope chat'))

    await waitFor(() => {
      expect(screen.getByTestId('runtime-plan-scope-task')).toHaveTextContent('none')
      expect(screen.queryByTestId('runtime-plan-progress-button')).not.toBeInTheDocument()
    })
  })

  test('inherits the destination cloud model for an external runtime action without opening its pane', async () => {
    const modelSelection = {
      modelName: 'deepseek-v4-flash',
      modelType: 'user' as const,
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-chat-completions',
        reasoning: 'high',
      },
    }
    const work = createRuntimeWork()
    const task = work.projects[0].deviceWorkspaces[0].tasks[0]
    task.runtime = 'codex'
    task.modelSelection = modelSelection
    const sendRuntimeMessage = vi.fn().mockResolvedValue({ accepted: true, taskId: 'runtime-a' })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(work),
      sendRuntimeMessage,
    })
    renderWorkbench(
      <ExternalRuntimeSendProbe />,
      createWorkbenchServices({
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      })
    )

    await userEvent.click(await screen.findByText('repair pull request'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledOnce())
    expect(sendRuntimeMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: {
          deviceId: 'device-1',
          taskId: 'runtime-a',
          workspacePath: '/workspace/project-alpha',
        },
        modelId: modelSelection.modelName,
        modelType: modelSelection.modelType,
        modelOptions: modelSelection.options,
        modelSelection,
      })
    )
  })

  test('removes an external optimistic user message when sending fails', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage: vi.fn().mockResolvedValue({
        accepted: false,
        taskId: 'runtime-a',
        error: 'send failed',
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <ExternalRuntimeSendProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('repair pull request'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('修复 PR #2631')
    )
  })

  test('clears browser annotations when a busy follow-up is queued or sent as guidance', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guideRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      success: true,
      taskId: 'runtime-a',
      guidanceId: 'browser-annotation-guidance',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
          },
        ],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })

    await userEvent.click(screen.getByTestId('follow-up-add-browser-annotation'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:')
    expect(screen.getByTestId('code-comment-context-count')).toHaveTextContent('0')
    expect(screen.getByTestId('browser-annotation-command')).toHaveTextContent('1:send_success')

    await userEvent.click(screen.getByTestId('follow-up-add-browser-annotation'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByTestId('capture-idle-follow-up-send'))
    await userEvent.click(screen.getByText('send follow-up as guidance'))

    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    expect(guideRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Use a clearer label'),
      })
    )
    expect(screen.getByTestId('code-comment-context-count')).toHaveTextContent('0')
    expect(screen.getByTestId('browser-annotation-command')).toHaveTextContent('2:send_success')
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('shows the runtime rejection in the active pane when a follow-up send fails', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: false,
      taskId: 'runtime-a',
      error: 'runtime send failed',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() =>
      expect(screen.getByTestId('pane-session-error')).toHaveTextContent(
        i18n.t('workbench.project_chat_send_failed')
      )
    )
    expect(screen.getByTestId('composer-input')).toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-error')).toHaveTextContent('')
  })

  test('marks an existing runtime task running while a follow-up send is pending', async () => {
    const sendResponse = deferred<{ accepted: boolean; taskId: string }>()
    const sendRuntimeMessage = vi.fn().mockReturnValue(sendResponse.promise)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')

    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')

    await act(async () => {
      sendResponse.resolve({ accepted: true, taskId: 'runtime-a' })
      await sendResponse.promise
    })
  })

  test('keeps project chat composer state scoped to each runtime pane', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockImplementation(({ taskId }) =>
        Promise.resolve({
          taskId,
          workspacePath: '/workspace/project-alpha',
          runtime: 'claude_code',
          messages: [{ id: `${taskId}:user:1`, role: 'user', content: `message ${taskId}` }],
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<FollowUpProbe />, services)

    await userEvent.click(await screen.findByText('open follow-up runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('default')
    )
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('0')

    await userEvent.click(screen.getByText('enable follow-up plan mode'))
    await userEvent.click(screen.getByText('add image attachment'))
    expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('plan')
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('1')

    await userEvent.click(screen.getByText('open follow-up runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('default')
    )
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('0')

    await userEvent.click(screen.getByText('open follow-up runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('plan')
    )
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('1')
  })

  test('publishes a composer draft without rerendering the workbench or pane', async () => {
    const rendered = vi.fn()
    function DraftIsolationProbe() {
      const { paneSession } = useWorkbenchProbeSession()
      rendered()
      return (
        <>
          <button onClick={() => paneSession.setInput('Isolated draft')}>Publish draft</button>
          <output data-testid="draft-isolation-current">
            <ScopedDraftText store={paneSession.draftStore} scope={paneSession.scopeKey} />
          </output>
          <output data-testid="draft-isolation-other">
            <ScopedDraftText store={paneSession.draftStore} scope="pane:other" />
          </output>
        </>
      )
    }

    await act(async () => {
      renderWorkbench(<DraftIsolationProbe />)
    })
    const publish = screen.getByRole('button', { name: 'Publish draft' })
    rendered.mockClear()
    act(() => publish.click())
    expect(screen.getByTestId('draft-isolation-current')).toHaveTextContent('Isolated draft')
    expect(screen.getByTestId('draft-isolation-other')).toBeEmptyDOMElement()
    expect(rendered).not.toHaveBeenCalled()
  })

  test('keeps blank chat draft when clearing a project chat context', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    await userEvent.click(screen.getByText('add image attachment'))
    const blankChatKey = screen.getByTestId('standalone-chat-key').textContent

    await userEvent.click(screen.getByText('clear project'))

    expect(screen.getByTestId('current-project-name')).toHaveTextContent('none')
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(blankChatKey ?? '')
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('project-attachment-count')).toHaveTextContent('1')
  })

  test('keeps blank chat draft when starting a project chat from a runtime task', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'message runtime-a' }],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<ProjectSendProbe />, services)

    await userEvent.click(await screen.findByText('select project'))
    await userEvent.click(screen.getByText('set input'))
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
    const blankChatKey = screen.getByTestId('standalone-chat-key').textContent

    await userEvent.click(screen.getByText('open project runtime task'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    await userEvent.click(screen.getByText('start new project chat'))

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    )
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(blankChatKey ?? '')
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
  })

  test('starts standalone chat with a fresh blank draft scope', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await waitFor(() => expect(screen.getByText('start standalone chat')).toBeInTheDocument())
    await userEvent.click(screen.getByText('set input'))
    expect(screen.getByTestId('composer-input')).toHaveTextContent('修复 CI')
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent('0')

    await userEvent.click(screen.getByText('start standalone chat'))

    await waitFor(() => expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent('1'))
    expect(screen.getByTestId('composer-input')).toHaveTextContent('')
  })

  test('hydrates queued plugin trial input into a fresh standalone chat', async () => {
    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$Documents](plugin://documents@OpenAI Bundled) ',
        pluginName: 'Documents',
        app: {
          id: 'plugin:documents',
          name: 'Documents',
          pluginKey: 'documents',
        },
        templates: [
          {
            name: 'Draft a document',
            path: 'draft-document',
            description: 'Draft a document from the current context',
          },
        ],
      })
    )

    renderWorkbench(<ProjectSendProbe />)

    await waitFor(() => expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent('1'))
    expect(screen.getByTestId('composer-input')).toHaveTextContent('Documents')
    expect(screen.getByTestId('trial-plugin-app')).toHaveTextContent('documents')
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('lets only the active workspace tab consume a queued plugin trial', async () => {
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    render(
      <>
        <WorkbenchProvider
          taskRouteActive
          user={user}
          services={createWorkbenchServices()}
          consumePluginTrials={false}
        >
          <WorkbenchProbeSessionProvider>
            <PluginTrialInputProbe testId="inactive-plugin-trial-input" />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
        <WorkbenchProvider
          taskRouteActive
          user={user}
          services={createWorkbenchServices()}
          consumePluginTrials
        >
          <WorkbenchProbeSessionProvider>
            <PluginTrialInputProbe testId="active-plugin-trial-input" />
          </WorkbenchProbeSessionProvider>
        </WorkbenchProvider>
      </>
    )

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$Documents](plugin://documents@wegent) ',
        pluginName: 'Documents',
        openInNewChat: true,
      })
    )
    act(() => window.dispatchEvent(new Event(PLUGIN_TRIAL_QUEUED_EVENT)))

    await waitFor(() =>
      expect(screen.getByTestId('active-plugin-trial-input')).toHaveTextContent('Documents')
    )
    expect(screen.getByTestId('inactive-plugin-trial-input')).toBeEmptyDOMElement()
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('preserves a queued plugin trial until the workspace tab becomes active', async () => {
    const user = { id: 1, user_name: 'alice', email: 'a@b.c' }
    const services = createWorkbenchServices()
    const renderProvider = (consumePluginTrials: boolean) => (
      <WorkbenchProvider
        taskRouteActive
        user={user}
        services={services}
        consumePluginTrials={consumePluginTrials}
      >
        <WorkbenchProbeSessionProvider>
          <PluginTrialInputProbe testId="deferred-plugin-trial-input" />
        </WorkbenchProbeSessionProvider>
      </WorkbenchProvider>
    )
    const view = render(renderProvider(false))

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$Documents](plugin://documents@wegent) ',
        pluginName: 'Documents',
        openInNewChat: true,
      })
    )
    act(() => window.dispatchEvent(new Event(PLUGIN_TRIAL_QUEUED_EVENT)))

    expect(screen.getByTestId('deferred-plugin-trial-input')).toBeEmptyDOMElement()
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).not.toBeNull()

    view.rerender(renderProvider(true))

    await waitFor(() =>
      expect(screen.getByTestId('deferred-plugin-trial-input')).toHaveTextContent('Documents')
    )
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('hydrates queued plugin trial input into the current runtime task', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await userEvent.click(await screen.findByText('open project runtime task'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    const standaloneChatKey = screen.getByTestId('standalone-chat-key').textContent

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$Documents](plugin://documents@OpenAI Bundled) ',
        pluginName: 'Documents',
      })
    )
    window.dispatchEvent(new Event('wework:plugin-trial-queued'))

    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveTextContent('Documents'))
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
      'device-1:runtime-a'
    )
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(standaloneChatKey ?? '')
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('opens a queued plugin trial in a new chat under the current project', async () => {
    renderWorkbench(<ProjectSendProbe />)

    await userEvent.click(await screen.findByText('open project runtime task'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    const standaloneChatKey = Number(screen.getByTestId('standalone-chat-key').textContent)

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$Documents](plugin://documents@OpenAI Bundled) ',
        pluginName: 'Documents',
        openInNewChat: true,
      })
    )
    window.dispatchEvent(new Event('wework:plugin-trial-queued'))

    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveTextContent('Documents'))
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(
      String(standaloneChatKey + 1)
    )
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('opens a queued plugin trial under its explicit target project', async () => {
    renderWorkbench(<ProjectSendProbe />)
    await screen.findByText('open project runtime task')
    const standaloneChatKey = Number(screen.getByTestId('standalone-chat-key').textContent)

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$智能工作台开发助手](plugin://smart-app-builder@wework-personal) ',
        pluginName: '智能工作台开发助手',
        openInNewChat: true,
        targetProject: {
          id: 7,
          name: 'Wegent',
          tasks: [],
          config: {
            mode: 'workspace',
            execution: { targetType: 'local' },
            workspace: {
              source: 'local_path',
              localPath: '/tmp/blank-workbench',
            },
          },
        },
      })
    )
    act(() => window.dispatchEvent(new Event('wework:plugin-trial-queued')))

    await waitFor(() =>
      expect(screen.getByTestId('composer-input')).toHaveTextContent('智能工作台开发助手')
    )
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('Wegent')
    expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent('none')
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(
      String(standaloneChatKey + 1)
    )
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('opens a queued plugin trial in its explicit local workspace', async () => {
    renderWorkbench(<ProjectSendProbe />)
    await screen.findByText('open project runtime task')
    const standaloneChatKey = Number(screen.getByTestId('standalone-chat-key').textContent)

    sessionStorage.setItem(
      'wework:pending-plugin-trial',
      JSON.stringify({
        input: '[$智能工作台开发助手](plugin://smart-app-builder@wework-personal) ',
        pluginName: '智能工作台开发助手',
        openInNewChat: true,
        targetWorkspace: {
          deviceId: 'device-1',
          path: '/tmp/blank-workbench',
        },
      })
    )
    act(() => window.dispatchEvent(new Event('wework:plugin-trial-queued')))

    await waitFor(() =>
      expect(screen.getByTestId('composer-input')).toHaveTextContent('智能工作台开发助手')
    )
    expect(screen.getByTestId('current-project-name')).toHaveTextContent('none')
    expect(screen.getByTestId('standalone-device-id')).toHaveTextContent('device-1')
    expect(screen.getByTestId('standalone-workspace-path')).toHaveTextContent(
      '/tmp/blank-workbench'
    )
    expect(screen.getByTestId('standalone-chat-key')).toHaveTextContent(
      String(standaloneChatKey + 1)
    )
    expect(sessionStorage.getItem('wework:pending-plugin-trial')).toBeNull()
  })

  test('sends a follow-up message after setting a goal in an existing runtime task', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const setRuntimeGoal = vi.fn().mockImplementation(request =>
      Promise.resolve({
        accepted: true,
        goal: createRuntimeGoal({
          objective: request.objective ?? '现有目标',
          status: request.status ?? 'active',
        }),
      })
    )
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
      setRuntimeGoal,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up goal'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(setRuntimeGoal).not.toHaveBeenCalled()
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      initialGoal: {
        objective: '继续修',
        status: 'active',
        tokenBudget: null,
      },
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
    })
    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-goal-flags')).toHaveTextContent('goal:继续修')
  })

  test('sends the currently selected model with runtime follow-up messages', async () => {
    const models: UnifiedModel[] = [
      {
        name: 'codex-gpt-5.5',
        type: 'runtime',
        modelId: 'gpt-5.5',
        runtime: { family: 'openai.openai-responses' },
      },
      {
        name: 'gpt-5-2025-08-07',
        type: 'public',
        displayName: '海外:gpt-5-2025-08-07',
        provider: 'openai',
        runtime: { family: 'openai', provider: 'openai' },
      },
    ]
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: models }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-model-statuses')).toHaveTextContent(
        'gpt-5-2025-08-07:enabled'
      )
    )
    await userEvent.click(screen.getByText('select gpt model'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-selected-model')).toHaveTextContent('gpt-5-2025-08-07')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '继续修',
        modelId: 'gpt-5-2025-08-07',
        modelType: 'public',
      })
    )
  })

  test('sends default model options with runtime follow-up messages', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: [] }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('enable follow-up plan mode'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '继续修',
        modelOptions: { collaborationMode: 'plan' },
      })
    )
  })

  test('sends runtime model fields with implementation plan confirmations', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:assistant:1', role: 'assistant', content: 'plan' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      modelApi: {
        listModels: vi.fn().mockResolvedValue({ data: [] }),
      },
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    } as Partial<WorkbenchServices>)

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('plan')
    )
    await userEvent.click(screen.getByText('enable follow-up plan mode'))
    expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('plan')
    await userEvent.click(screen.getByText('submit implementation confirmation'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('follow-up-collaboration-mode')).toHaveTextContent('default')
    expect(sendRuntimeMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '是的，执行此计划',
        modelOptions: { collaborationMode: 'default' },
      })
    )
    expect(sendRuntimeMessage).toHaveBeenCalledWith(
      expect.not.objectContaining({
        requestUserInputResponse: expect.anything(),
      })
    )
  })

  test('queues runtime messages while current response is running', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(screen.getByTestId('composer-input')).toHaveTextContent('')
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-error')).toHaveTextContent('')
  })

  test('queues runtime messages while an assistant stream is active before runtime status refreshes', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      totalTasks: 1,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(runningRuntimeWork),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(screen.getByTestId('composer-input')).toHaveTextContent('')
  })

  test('restores queued follow-ups after switching away from a streaming task', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockImplementation((address: RuntimeTaskAddress) =>
        Promise.resolve({
          taskId: address.taskId,
          workspacePath: '/workspace/project-alpha',
          runtime: 'claude_code',
          messages: [
            {
              id: `${address.taskId}:user:1`,
              role: 'user',
              content: `message ${address.taskId}`,
            },
          ],
        })
      ),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(<FollowUpProbe />, services)

    await userEvent.click(await screen.findByText('open follow-up runtime a'))
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    act(() => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await userEvent.click(screen.getByText('open follow-up runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
        'device-1:runtime-b'
      )
    )
    expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement()
    await act(async () => {
      await Promise.resolve()
    })
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await userEvent.click(screen.getByText('open follow-up runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('applies supervisor stream updates without an out-of-order runtime work refresh', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const listRuntimeWork = vi.fn().mockResolvedValue(createRuntimeWork())
    const runtimeWorkApi = createRuntimeWorkApiMock({ listRuntimeWork })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeTopLevelStreamLifecycleProbe />
        <RuntimePaneSendProbe />
      </>,
      services
    )

    await waitFor(() => expect(streamHandlers.onRuntimeSupervisorUpdated).toBeDefined())
    const callsBeforeUpdate = listRuntimeWork.mock.calls.length

    act(() => {
      streamHandlers.onRuntimeSupervisorUpdated?.({
        taskId: 'runtime-a',
        subtaskId: 'supervisor-state-1',
        deviceId: 'device-1',
        supervisor: {
          mode: 'auto',
          status: 'active',
          instructions: 'Keep the task focused',
          modelSelection: {
            modelName: 'supervisor-model',
            modelType: 'public',
          },
          intervalSeconds: 30,
          lastEvaluatedAt: 1786557741000,
          lastContentHash: 'latest',
          lastError: null,
          suggestions: [],
        },
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-a-supervisor-last-evaluated')).toHaveTextContent(
        '1786557741000'
      )
    )
    expect(listRuntimeWork).toHaveBeenCalledTimes(callsBeforeUpdate)
  })

  test.each(['task snapshot', 'cloud work lists'])(
    'preserves supervisor events received during a %s request',
    async refreshKind => {
      let streamHandlers: ChatStreamHandlers = {}
      const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
        if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
        return vi.fn()
      })
      const cloudRefresh = refreshKind === 'cloud work lists'
      const listRuntimeWork = vi
        .fn()
        .mockResolvedValue(
          cloudRefresh ? createRuntimeWork({ projects: [], totalTasks: 0 }) : createRuntimeWork()
        )
      const listCloudRuntimeWork = vi.fn().mockResolvedValue(createRuntimeWork())
      const snapshotList = cloudRefresh ? listCloudRuntimeWork : listRuntimeWork
      const runtimeWorkApi = createRuntimeWorkApiMock({ listRuntimeWork })
      const services = createWorkbenchServices({
        runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
        ...(cloudRefresh
          ? {
              deviceApi: {
                listDevices: vi.fn().mockResolvedValue([createDevice({ device_id: 'local' })]),
              } as WorkbenchServices['deviceApi'],
              cloudBackgroundApi: {
                listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'cloud' })]),
                listRuntimeWork: listCloudRuntimeWork,
              },
            }
          : {}),
        chatStream: {
          subscribe,
        } as unknown as WorkbenchServices['chatStream'],
      })

      renderWorkbench(
        <>
          <BootstrapProbe />
          <RuntimeTopLevelStreamLifecycleProbe />
          <RuntimePaneSendProbe />
        </>,
        services
      )

      await waitFor(() => expect(streamHandlers.onRuntimeSupervisorUpdated).toBeDefined())
      await waitFor(() =>
        expect(screen.getByTestId('runtime-local-task-count')).toHaveTextContent('3')
      )
      const callsBeforeSnapshot = snapshotList.mock.calls.length
      const pendingSnapshot = deferred<RuntimeWorkListResponse>()
      snapshotList.mockReturnValueOnce(pendingSnapshot.promise)
      act(() => {
        if (refreshKind !== 'task snapshot') {
          screen.getByRole('button', { name: 'Refresh work lists' }).click()
        } else {
          streamHandlers.onRuntimeGoalUpdated?.({
            taskId: 'runtime-a',
            deviceId: 'device-1',
            goal: null,
          })
        }
      })

      await waitFor(() =>
        expect(snapshotList.mock.calls.length).toBeGreaterThan(callsBeforeSnapshot)
      )

      act(() => {
        streamHandlers.onRuntimeSupervisorUpdated?.({
          taskId: 'runtime-a',
          subtaskId: 'supervisor-state-1',
          deviceId: 'device-1',
          supervisor: {
            mode: 'auto',
            status: 'active',
            instructions: 'Keep the task focused',
            modelSelection: {
              modelName: 'supervisor-model',
              modelType: 'public',
            },
            intervalSeconds: 30,
            lastEvaluatedAt: 1786557741000,
            lastContentHash: 'latest',
            lastError: null,
            suggestions: [],
          },
        })
      })

      await waitFor(() =>
        expect(screen.getByTestId('runtime-a-supervisor-last-evaluated')).toHaveTextContent(
          '1786557741000'
        )
      )
      await act(async () => {
        const staleWork = createRuntimeWork()
        staleWork.projects[0].deviceWorkspaces[0].tasks[0].supervisor = {
          mode: 'auto',
          status: 'checking',
          instructions: 'Keep the task focused',
          intervalSeconds: 30,
          lastEvaluatedAt: 1,
          suggestions: [],
        }
        pendingSnapshot.resolve(staleWork)
        await pendingSnapshot.promise
      })
      expect(screen.getByTestId('runtime-a-supervisor-last-evaluated')).toHaveTextContent(
        '1786557741000'
      )
    }
  )

  test('hides the runtime goal when the settled task reports the goal complete', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const getRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ objective: '实现目标', status: 'active' }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeGoal })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('实现目标')
    )

    await act(async () => {
      streamHandlers.onRuntimeGoalUpdated?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        goal: createRuntimeGoal({ objective: '实现目标', status: 'complete' }),
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('none')
    )
  })

  test('clears a missing Claude goal from the executor snapshot after the turn settles', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const getRuntimeGoal = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        goal: createRuntimeGoal({ objective: '完成 Claude 目标', status: 'active' }),
      })
      .mockResolvedValue({
        accepted: true,
        goal: null,
      })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeGoal,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimeOpenProbe runtime="claude_code" />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('active')
    )

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: 'done',
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('none')
    )
    expect(getRuntimeGoal).toHaveBeenCalledTimes(2)
  })

  test('aligns cached and lifecycle Goal projections with the authoritative snapshot', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const address: RuntimeTaskAddress = {
      deviceId: 'device-1',
      taskId: 'runtime-a',
      workspacePath: '/workspace/project-alpha',
    }
    const getRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({
        objective: '权威目标',
        status: 'paused',
        updatedAt: 1780000000001,
      }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeGoal })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <RuntimeGoalStatusProbe address={address} />
      </>,
      services
    )
    await screen.findByText('open runtime a')
    setRuntimeConversationGoal(
      address,
      createRuntimeGoal({ objective: '过期的目标投影', status: 'active' })
    )

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: address.taskId,
        subtaskId: '101',
        deviceId: address.deviceId,
        result: 'done',
      })
    })

    await waitFor(() =>
      expect(getRuntimeGoal).toHaveBeenCalledWith({
        address: expect.objectContaining({
          deviceId: address.deviceId,
          taskId: address.taskId,
        }),
      })
    )
    await waitFor(() => expect(getRuntimeConversationMetadata(address).goal?.status).toBe('paused'))
    expect(screen.getByTestId('runtime-lifecycle-goal-status')).toHaveTextContent('paused')
  })

  test('keeps an active runtime goal active while the task list is between automatic turns', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                      status: 'idle',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeGoal: vi.fn().mockResolvedValue({
        accepted: true,
        goal: createRuntimeGoal({ status: 'active' }),
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))

    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')
    )
    expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('active')
  })

  test('applies a delayed runtime goal after transcript hydration updates the conversation cache', async () => {
    const runtimeGoal = deferred<{
      accepted: boolean
      goal: RuntimeGoal
    }>()
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: false,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: '继续实现目标' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: '等待恢复',
            status: 'done',
            subtaskId: '101',
          },
        ],
      }),
      getRuntimeGoal: vi.fn().mockReturnValue(runtimeGoal.promise),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('等待恢复')
    )

    await act(async () => {
      runtimeGoal.resolve({
        accepted: true,
        goal: createRuntimeGoal({ objective: '恢复中的目标', status: 'active' }),
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('恢复中的目标')
    )
    expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('active')
  })

  test('reloads the runtime goal after the persisted task address is hydrated', async () => {
    const getRuntimeGoal = vi.fn().mockImplementation(({ address }) =>
      Promise.resolve(
        address.workspacePath
          ? {
              accepted: true,
              goal: createRuntimeGoal({
                objective: '重载后恢复的目标',
                status: 'active',
              }),
            }
          : {
              accepted: false,
              goal: null,
              error: 'runtime task was not found',
            }
      )
    )
    const runtimeWorkApi = createRuntimeWorkApiMock({ getRuntimeGoal })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimePaneAddressHydrationProbe />, services)

    await waitFor(() => expect(getRuntimeGoal).toHaveBeenCalledTimes(1))
    expect(getRuntimeGoal).toHaveBeenLastCalledWith({
      address: {
        deviceId: 'device-1',
        taskId: 'runtime-a',
      },
    })
    expect(screen.getByTestId('hydrated-runtime-goal')).toHaveTextContent('none')

    await userEvent.click(screen.getByText('hydrate runtime address'))

    await waitFor(() => expect(getRuntimeGoal).toHaveBeenCalledTimes(2))
    expect(getRuntimeGoal).toHaveBeenLastCalledWith({
      address: {
        deviceId: 'device-1',
        taskId: 'runtime-a',
        runtime: 'codex',
        threadId: 'thread-a',
        workspacePath: '/workspace/project-alpha',
      },
    })
    expect(screen.getByTestId('hydrated-runtime-goal')).toHaveTextContent('重载后恢复的目标')
  })

  test('restores a goal task as running when reopened with a streaming transcript', async () => {
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                      status: 'active',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: true,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: '继续实现目标' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: '正在输出',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      }),
      getRuntimeGoal: vi.fn().mockResolvedValue({
        accepted: true,
        goal: createRuntimeGoal({ status: 'active' }),
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))

    await waitFor(() =>
      expect(screen.getByTestId('runtime-message-statuses')).toHaveTextContent(
        'assistant:streaming'
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')
    )
    expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('active')
  })

  test('loads transcript history once while the live stream owns a running task', async () => {
    const runningWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const getRuntimeTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: true,
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: '继续后台任务' }],
      })
      .mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: false,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: '继续后台任务' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: '后台任务已完成',
            status: 'done',
            subtaskId: '101',
          },
        ],
      })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(runningWork),
      getRuntimeTranscript,
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')
    )
    expect(getRuntimeTranscript).toHaveBeenCalledTimes(1)
    expect(getRuntimeTranscript).toHaveBeenCalledWith(
      {
        deviceId: 'device-1',
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        limit: 5,
      },
      { signal: expect.any(AbortSignal) }
    )
    expect(screen.queryByText('后台任务已完成')).not.toBeInTheDocument()
    expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')
  })

  test('restores partial output only after the local runtime transport is replaced', async () => {
    const runningWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: true,
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      totalTasks: 1,
    })
    const getRuntimeTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: true,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: '执行命令' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: '已经输出的中间内容',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      })
      .mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        running: false,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: '执行命令' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: '已经输出的中间内容',
            status: 'done',
            subtaskId: '101',
          },
        ],
      })
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(runningWork),
      getRuntimeTranscript,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-message-statuses')).toHaveTextContent(
        'assistant:streaming'
      )
    )
    expect(getRuntimeTranscript).toHaveBeenCalledTimes(1)

    await act(async () => {
      streamHandlers.onRuntimeTransportReplaced?.({
        previousRuntimeInstanceId: 'runtime-instance-a',
        runtimeInstanceId: 'runtime-instance-b',
      })
    })

    await waitFor(() => expect(getRuntimeTranscript).toHaveBeenCalledTimes(2))
    expect(getRuntimeTranscript).toHaveBeenLastCalledWith(
      {
        deviceId: 'device-1',
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        limit: 5,
        runtimeHandle: undefined,
        threadId: undefined,
      },
      { signal: expect.any(AbortSignal) }
    )
    await waitFor(() =>
      expect(screen.getByTestId('runtime-message-statuses')).toHaveTextContent('assistant:done')
    )
    expect(screen.getByText('已经输出的中间内容')).toBeInTheDocument()
    expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')
  })

  test('resumes a paused runtime goal when editing and sending its objective', async () => {
    const setRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ objective: '更新后的目标', status: 'active' }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeGoal: vi.fn().mockResolvedValue({
        accepted: true,
        goal: createRuntimeGoal({ status: 'paused' }),
      }),
      setRuntimeGoal,
      sendRuntimeMessage: vi.fn().mockResolvedValue({ accepted: true, taskId: 'runtime-a' }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('paused')
    )
    await userEvent.click(screen.getByText('edit runtime goal'))
    await userEvent.click(screen.getByText('set edited runtime goal'))
    await userEvent.click(screen.getByText('send runtime goal'))

    expect(setRuntimeGoal).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(runtimeWorkApi.sendRuntimeMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          initialGoal: {
            objective: '更新后的目标',
            status: 'active',
            tokenBudget: null,
          },
          message: '更新后的目标',
        })
      )
    )
    expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('active')
  })

  test('resumes a paused Claude goal by starting another native Goal turn', async () => {
    const setRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ objective: '继续 Claude 目标', status: 'active' }),
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeGoal: vi.fn().mockResolvedValue({
        accepted: true,
        goal: createRuntimeGoal({ objective: '继续 Claude 目标', status: 'paused' }),
      }),
      setRuntimeGoal,
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-goal-status')).toHaveTextContent('paused')
    )
    await userEvent.click(screen.getByText('resume runtime goal'))

    await waitFor(() =>
      expect(sendRuntimeMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          address: expect.objectContaining({
            taskId: 'runtime-a',
          }),
          initialGoal: {
            objective: '继续 Claude 目标',
            status: 'active',
            tokenBudget: null,
          },
          message: '继续 Claude 目标',
        })
      )
    )
    expect(setRuntimeGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({
          taskId: 'runtime-a',
        }),
        status: 'active',
      })
    )
  })

  test('accepts current runtime stream blocks with their full task address', async () => {
    let streamHandlers: Parameters<WorkbenchServices['chatStream']['subscribe']>[0] | null = null
    const subscribe = vi.fn(handlers => {
      if (handlers.onBlockCreated) streamHandlers = handlers
      return vi.fn()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    await waitFor(() => expect(streamHandlers?.onChatStart).toBeDefined())
    await waitFor(() => expect(streamHandlers?.onBlockCreated).toBeDefined())

    await act(async () => {
      streamHandlers?.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('正在思考')
    )

    await act(async () => {
      streamHandlers?.onBlockCreated?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        block: {
          id: 'tool-1',
          type: 'tool',
          tool_name: 'exec_command',
          status: 'pending',
        },
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent(
        'tool:exec_command:pending'
      )
    )
  })

  test('routes top-level runtime stream lifecycle events through the shared store', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (handlers.onChatStart) streamHandlers = handlers
      return vi.fn()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                      status: 'done',
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(<RuntimeTopLevelStreamLifecycleProbe />, services)

    await waitFor(() =>
      expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
        'idle:idle'
      )
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())

    act(() => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
    })
    expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
      'running:streaming'
    )

    act(() => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
        'idle:idle'
      )
    )

    act(() => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
      'running:streaming'
    )

    act(() => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
        'idle:idle'
      )
    )
  })

  test('updates runtime titles without mutating Issues during lifecycle reconciliation', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const updateLoopItem = vi.fn()
    const initialRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: false,
                  status: 'active',
                  completedAt: 1_786_686_568_931,
                },
                {
                  taskId: 'runtime-b',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime B',
                  runtime: 'codex',
                  running: false,
                  status: 'done',
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 2,
    })
    const settledRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: false,
                  status: 'active',
                  completedAt: 1_786_686_568_932,
                },
                {
                  taskId: 'runtime-b',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Stale Runtime B',
                  runtime: 'codex',
                  running: false,
                  status: 'done',
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 2,
    })
    const listRuntimeWork = vi
      .fn()
      .mockResolvedValueOnce(initialRuntimeWork)
      .mockResolvedValue(settledRuntimeWork)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
      projectSpaceApis: {
        local: { updateLoopItem },
      } as unknown as WorkbenchServices['projectSpaceApis'],
    })

    renderWorkbench(
      <>
        <RuntimeTopLevelStreamLifecycleProbe />
        <RuntimePaneSendProbe />
      </>,
      services
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(1))
    act(() => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
    })

    act(() => {
      streamHandlers.onRuntimeTaskTitleUpdated?.({
        taskId: 'runtime-a',
        subtaskId: 'friendly-title',
        deviceId: 'device-1',
        title: '修复登录回调',
      })
    })

    act(() => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('runtime-local-task-titles')).toHaveTextContent(
      '修复登录回调|Runtime B'
    )
    expect(screen.getByTestId('runtime-local-task-titles')).not.toHaveTextContent('Stale Runtime B')
    expect(screen.getByTestId('runtime-a-task-status')).toHaveTextContent('done')
    expect(updateLoopItem).not.toHaveBeenCalled()
  })

  test('does not backfill historical runtime tasks into My Tasks during load', async () => {
    const trackProjectTask = vi.fn().mockResolvedValue({
      item: {
        id: 'WORK-1',
        cloud_project_id: 'default-work-items',
        title: 'Runtime A',
      },
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, key: 'wegent', name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                    },
                    {
                      taskId: 'runtime-bound',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Already bound',
                      runtime: 'codex',
                      status: 'queued',
                      runtimeHandle: {
                        cloudProjectId: 'project-1',
                        loopItemId: 'WEG-1',
                      },
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 2,
        })
      ),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      projectSpaceApis: {
        local: {
          trackProjectTask,
        },
      } as unknown as WorkbenchServices['projectSpaceApis'],
    })

    renderWorkbench(<div />, services)

    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1))
    expect(trackProjectTask).not.toHaveBeenCalled()
  })

  test('polls the cloud executor until idle when the cached snapshot predates the active turn', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: false,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    let executorSettling = false
    let settleSnapshotReads = 0
    const firstSettlementRead = deferred<RuntimeWorkListResponse>()
    const listRuntimeWork = vi.fn().mockResolvedValue(idleRuntimeWork)
    const listCloudRuntimeWork = vi.fn().mockImplementation(() => {
      if (!executorSettling) return Promise.resolve(idleRuntimeWork)
      settleSnapshotReads += 1
      return settleSnapshotReads === 1
        ? firstSettlementRead.promise
        : Promise.resolve(idleRuntimeWork)
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listRuntimeWork: listCloudRuntimeWork,
      },
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')

    const cloudListCallsBeforeSettlement = listCloudRuntimeWork.mock.calls.length
    executorSettling = true
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() =>
      expect(listCloudRuntimeWork.mock.calls.length).toBeGreaterThan(cloudListCallsBeforeSettlement)
    )
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await act(async () => {
      firstSettlementRead.resolve(runningRuntimeWork)
      await firstSettlementRead.promise
    })
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(settleSnapshotReads).toBeGreaterThanOrEqual(2)
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
    })
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
  })

  test('uses the transcript to settle an ephemeral task omitted from runtime work', async () => {
    const streamHandlers: ChatStreamHandlers[] = []
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      streamHandlers.push(handlers)
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const emptyRuntimeWork = createRuntimeWork({
      projects: [],
      chats: [],
      totalTasks: 0,
    })
    let executorSettling = false
    const listRuntimeWork = vi.fn().mockResolvedValue(emptyRuntimeWork)
    const getRuntimeTranscript = vi.fn().mockImplementation((request: RuntimeTranscriptRequest) => {
      const includeRecoveredAnswer =
        executorSettling && request.refresh === true && request.limit === undefined
      return Promise.resolve({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          ...(includeRecoveredAnswer
            ? [{ id: 'runtime-a:assistant:1', role: 'assistant', content: 'recovered answer' }]
            : []),
        ],
        running: !executorSettling,
        turns: includeRecoveredAnswer
          ? [
              {
                id: '101',
                status: 'completed',
                items: [
                  {
                    id: 'runtime-a:assistant:1',
                    type: 'assistant_text',
                    content: 'recovered answer',
                  },
                ],
              },
            ]
          : [],
      })
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork,
        getRuntimeTranscript,
        sendRuntimeMessage,
      }) as WorkbenchServices['runtimeWorkApi'],
      cloudBackgroundApi: {
        listRuntimeWork,
      },
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    const ephemeral = renderWorkbenchWithLifecycleCoordinator(
      <>
        <EphemeralRuntimeLifecycleProbe />
        <FollowUpProbe />
      </>,
      services
    )

    act(() => {
      ephemeral.lifecycleStore.sendRequested(EPHEMERAL_STREAM_ADDRESS)
      ephemeral.lifecycleStore.sendAccepted(EPHEMERAL_STREAM_ADDRESS)
    })
    await userEvent.click(await screen.findByText('open ephemeral runtime'))
    await waitFor(() => expect(streamHandlers.some(handlers => handlers.onChatStart)).toBe(true))
    act(() => {
      for (const handlers of streamHandlers) {
        handlers.onChatStart?.({
          taskId: 'runtime-a',
          subtaskId: '101',
          shellType: 'Chat',
          deviceId: 'device-1',
        })
      }
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')

    executorSettling = true
    act(() => {
      for (const handlers of streamHandlers) {
        handlers.onChatDone?.({
          taskId: 'runtime-a',
          subtaskId: '101',
          deviceId: 'device-1',
          result: { value: 'done' },
        })
      }
    })

    await waitFor(() =>
      expect(getRuntimeTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: 'device-1',
          taskId: 'runtime-a',
          refresh: true,
        }),
        { signal: expect.any(AbortSignal) }
      )
    )
    await waitFor(() => expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('idle'))
    expect(
      getRuntimeConversationMessages(EPHEMERAL_STREAM_ADDRESS).some(message =>
        message.content.includes('recovered answer')
      )
    ).toBe(true)
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('ignores a superseded executor settlement snapshot response', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: false,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const staleIdleRefresh = deferred<RuntimeWorkListResponse>()
    let settlementPolling = false
    let settlementReads = 0
    const listRuntimeWork = vi.fn().mockImplementation(() => {
      if (!settlementPolling) return Promise.resolve(runningRuntimeWork)
      settlementReads += 1
      return settlementReads === 1 ? staleIdleRefresh.promise : Promise.resolve(runningRuntimeWork)
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: createRuntimeWorkApiMock({
        listRuntimeWork,
      }) as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimeTopLevelStreamLifecycleProbe />, services)
    await waitFor(() => expect(streamHandlers.onChatDone).toBeDefined())
    await waitFor(() =>
      expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
        'running:idle'
      )
    )

    settlementPolling = true
    act(() => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() => expect(settlementReads).toBe(1))

    act(() => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() => expect(settlementReads).toBeGreaterThanOrEqual(2))

    await act(async () => {
      staleIdleRefresh.resolve(idleRuntimeWork)
      await staleIdleRefresh.promise
    })
    await waitFor(() =>
      expect(listRuntimeWork.mock.settledResults.length).toBe(listRuntimeWork.mock.calls.length)
    )
    await waitFor(() =>
      expect(screen.getByTestId('top-level-runtime-stream-lifecycle')).toHaveTextContent(
        'running:idle'
      )
    )
  })

  test('waits for executor idle before sending a queued image message', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    let providerHasActiveTurn = true
    const sendRuntimeMessage = vi.fn().mockImplementation(() =>
      Promise.resolve(
        providerHasActiveTurn
          ? {
              accepted: false,
              taskId: 'runtime-a',
              error: 'runtime task is already running',
            }
          : {
              accepted: true,
              taskId: 'runtime-a',
            }
      )
    )
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: providerHasActiveTurn,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(() =>
        Promise.resolve({
          ...runningRuntimeWork,
          projects: runningRuntimeWork.projects.map(project => ({
            ...project,
            deviceWorkspaces: project.deviceWorkspaces.map(workspace => ({
              ...workspace,
              tasks: workspace.tasks.map(task => ({
                ...task,
                running: providerHasActiveTurn,
              })),
            })),
          })),
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('add image attachment'))
    await userEvent.click(screen.getByText('send follow-up'))

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(screen.getByTestId('queued-errors')).toHaveTextContent('')
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('继续修')

    providerHasActiveTurn = false
    await userEvent.click(screen.getByText('refresh work lists'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage.mock.calls[0][0].attachmentIds).toEqual([45])
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
    expect(screen.getByTestId('queued-errors')).toHaveTextContent('')
    expect(screen.getByTestId('runtime-open-messages').textContent?.match(/继续修/g)).toHaveLength(
      1
    )
  })

  test('refreshes stale idle state and queues a follow-up rejected by an active provider turn', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    let providerHasActiveTurn = false
    const runtimeWork = (running: boolean) =>
      createRuntimeWork({
        projects: [
          {
            project: { id: 7, name: 'Wegent' },
            deviceWorkspaces: [
              {
                id: 22,
                projectId: 7,
                deviceId: 'device-1',
                deviceName: 'Project Device',
                deviceStatus: 'online',
                workspacePath: '/workspace/project-alpha',
                mapped: true,
                available: true,
                tasks: [
                  {
                    taskId: 'runtime-a',
                    workspacePath: '/workspace/project-alpha',
                    title: 'Runtime A',
                    runtime: 'codex',
                    running,
                    continuable: true,
                    status: running ? 'running' : 'active',
                  },
                ],
              },
            ],
          },
        ],
        totalTasks: 1,
      })
    const sendRuntimeMessage = vi
      .fn()
      .mockImplementationOnce(async () => {
        providerHasActiveTurn = true
        return {
          accepted: false,
          taskId: 'runtime-a',
          error: 'runtime task is already running',
        }
      })
      .mockResolvedValue({
        accepted: true,
        taskId: 'runtime-a',
      })
    const listRuntimeWork = vi
      .fn()
      .mockImplementation(() => Promise.resolve(runtimeWork(providerHasActiveTurn)))
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('idle'))
    const listCallsBeforeSend = listRuntimeWork.mock.calls.length

    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    await waitFor(() =>
      expect(listRuntimeWork.mock.calls.length).toBeGreaterThan(listCallsBeforeSend)
    )
    await waitFor(() => expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('busy'))

    providerHasActiveTurn = false
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
    expect(screen.getByTestId('runtime-open-messages').textContent?.match(/继续修/g)).toHaveLength(
      1
    )
  })

  test('keeps a direct busy rejection queued until the task lifecycle changes', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  available: true,
                  workspacePath: '/workspace/project-alpha',
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const uploadLocalAttachmentToCloud = vi
      .fn()
      .mockRejectedValueOnce(new Error('runtime task is already running'))
      .mockResolvedValue(createImageAttachment({ id: 46 }))
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      attachmentApi: {
        uploadAttachment: vi.fn(),
        uploadLocalAttachmentToCloud,
      },
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('add local image attachment'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    expect(uploadLocalAttachmentToCloud).toHaveBeenCalledTimes(1)
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    expect(uploadLocalAttachmentToCloud).toHaveBeenCalledTimes(1)
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() => expect(uploadLocalAttachmentToCloud).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
  })

  test('keeps an executor-queued follow-up above the composer until it is cancelled or forced', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        taskId: 'runtime-a',
        status: 'queued',
        queuePosition: 2,
      })
      .mockResolvedValueOnce({
        accepted: true,
        taskId: 'runtime-a',
        status: 'queued',
        queuePosition: 1,
      })
    const cancelRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const forceStartRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  available: true,
                  workspacePath: '/workspace/project-alpha',
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
      cancelRuntimeTask,
      forceStartRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })
    appendRuntimeTerminalContext({
      taskId: 'runtime-a',
      sessionId: 'terminal-runtime-a',
      data: 'queued terminal output',
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-messages')).toHaveTextContent('user:first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    expect(screen.getByTestId('queued-runtime-state')).toHaveTextContent('runtime:2')
    expect(screen.getByTestId('follow-up-messages')).not.toHaveTextContent('user:继续修')
    expect(sendRuntimeMessage.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        additionalContext: expect.objectContaining({
          'wework.terminal.current': expect.any(Object),
        }),
      })
    )

    await userEvent.click(screen.getByTestId('queued-cancel-first'))

    await waitFor(() => expect(cancelRuntimeTask).toHaveBeenCalledTimes(1))
    expect(cancelRuntimeTask).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement())

    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await waitFor(() =>
      expect(screen.getByTestId('queued-runtime-state')).toHaveTextContent('runtime:1')
    )
    expect(sendRuntimeMessage.mock.calls[1][0]).not.toHaveProperty('additionalContext')

    await userEvent.click(screen.getByTestId('queued-force-start-first'))

    await waitFor(() => expect(forceStartRuntimeTask).toHaveBeenCalledTimes(1))
    expect(forceStartRuntimeTask).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    })
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    expect(screen.getByTestId('follow-up-messages')).not.toHaveTextContent('user:继续修')

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'forced-follow-up-turn',
        clientUserMessageId: sendRuntimeMessage.mock.calls[1][0].clientUserMessageId,
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })

    await waitFor(() => expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement())
    expect(screen.getByTestId('follow-up-messages')).toHaveTextContent('user:继续修')
  })

  test('retries a busy rejection when its blocking turn settles before the response returns', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const busyResponse = deferred<{
      accepted: boolean
      taskId: string
      error?: string
    }>()
    const sendRuntimeMessage = vi.fn().mockReturnValueOnce(busyResponse.promise).mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  available: true,
                  workspacePath: '/workspace/project-alpha',
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await act(async () => {
      busyResponse.resolve({
        accepted: false,
        taskId: 'runtime-a',
        error: 'runtime task is already running',
      })
      await busyResponse.promise
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
  })

  test('retries a queued busy rejection when another turn settles before the response returns', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const busyResponse = deferred<{
      accepted: boolean
      taskId: string
      error?: string
    }>()
    const sendRuntimeMessage = vi.fn().mockReturnValueOnce(busyResponse.promise).mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  available: true,
                  workspacePath: '/workspace/project-alpha',
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'initial-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(sendRuntimeMessage).not.toHaveBeenCalled()

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'initial-turn',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'provider-active-turn',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await act(async () => {
      busyResponse.resolve({
        accepted: false,
        taskId: 'runtime-a',
        error: 'runtime task is already running',
      })
      await busyResponse.promise
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
  })

  test('waits for the queued turn to start and drains the next item while another task is open', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const firstQueuedSend = deferred<{ accepted: boolean; taskId: string }>()
    const sendRuntimeMessage = vi
      .fn()
      .mockReturnValueOnce(firstQueuedSend.promise)
      .mockResolvedValue({
        accepted: true,
        taskId: 'runtime-a',
      })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: false,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    let runtimeRunning = true
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(runtimeRunning ? runningRuntimeWork : idleRuntimeWork)
        ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await userEvent.click(screen.getByText('set ls follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修|queued:执行ls')

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    runtimeRunning = false
    await userEvent.click(screen.getByText('refresh work lists'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
        runtime: 'claude_code',
      },
      clientUserMessageId: expect.any(String),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
    })
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修|queued:执行ls')

    await act(async () => {
      await new Promise(resolve => window.setTimeout(resolve, 50))
    })
    expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByText('open follow-up runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
        'device-1:runtime-b'
      )
    )
    expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement()

    runtimeRunning = true
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)
    firstQueuedSend.resolve({
      accepted: true,
      taskId: 'runtime-a',
    })
    await act(async () => {
      await firstQueuedSend.promise
    })
    expect(
      getRuntimeConversationQueuedMessages({
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      })
    ).toEqual([expect.objectContaining({ content: '执行ls', status: 'queued' })])

    runtimeRunning = false
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
      'device-1:runtime-b'
    )
    expect(sendRuntimeMessage.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        address: expect.objectContaining({ taskId: 'runtime-a' }),
        message: '执行ls',
      })
    )
    await userEvent.click(screen.getByText('open follow-up runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
        'device-1:runtime-a'
      )
    )
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(sendRuntimeMessage.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        message: '执行ls',
      })
    )
  })

  test.each([
    { outcome: 'accepted', initiallyPaused: false },
    { outcome: 'rejected', initiallyPaused: false },
    { outcome: 'transport', initiallyPaused: false },
    { outcome: 'rejected', initiallyPaused: true },
    { outcome: 'notify-failed', initiallyPaused: false },
  ] as const)(
    'execution cancellation preserves a background queue ($outcome, initiallyPaused=$initiallyPaused)',
    async ({ outcome, initiallyPaused }) => {
      const address = {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      } satisfies RuntimeTaskAddress
      let runtimeRunning = true
      const cancellation = deferred<{ accepted: boolean; taskId: string; error?: string }>()
      const cancelRuntimeTask = vi.fn().mockReturnValue(cancellation.promise)
      const sendRuntimeMessage = vi.fn().mockResolvedValue({
        accepted: true,
        taskId: address.taskId,
      })
      const runtimeWorkApi = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockImplementation(async () =>
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    deviceId: address.deviceId,
                    available: true,
                    workspacePath: address.workspacePath,
                    tasks: [
                      {
                        taskId: address.taskId,
                        workspacePath: address.workspacePath,
                        title: 'Runtime A',
                        runtime: 'claude_code',
                        running: runtimeRunning,
                        continuable: true,
                      },
                      {
                        taskId: 'runtime-b',
                        workspacePath: address.workspacePath,
                        title: 'Runtime B',
                        runtime: 'claude_code',
                        running: false,
                        continuable: true,
                      },
                    ],
                  },
                ],
              },
            ],
            totalTasks: 2,
          })
        ),
        getRuntimeTranscript: vi.fn().mockImplementation(async ({ taskId }) => ({
          taskId,
          workspacePath: address.workspacePath,
          runtime: 'claude_code',
          messages: [],
        })),
        cancelRuntimeTask,
        sendRuntimeMessage,
      })
      renderWorkbench(
        <>
          <FollowUpProbe />
          <ExecutionQueueCancelProbe address={address} />
          <RuntimeRunningTasksProbe />
        </>,
        createWorkbenchServices({
          runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
        })
      )
      await userEvent.click(await screen.findByText('open follow-up runtime a'))
      await waitFor(() =>
        expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('busy')
      )
      await userEvent.click(screen.getByText('set follow-up'))
      await userEvent.click(screen.getByText('send follow-up'))
      await userEvent.click(screen.getByText('set ls follow-up'))
      await userEvent.click(screen.getByText('send follow-up'))
      const queuedMessages = getRuntimeConversationQueuedMessages(address)
      expect(queuedMessages).toHaveLength(2)
      expect(sendRuntimeMessage).not.toHaveBeenCalled()
      await userEvent.click(screen.getByText('open follow-up runtime b'))
      await waitFor(() =>
        expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
          'device-1:runtime-b'
        )
      )
      if (initiallyPaused) {
        act(() => cacheRuntimeConversationQueuePaused(address, true))
      }
      if (outcome === 'notify-failed') {
        runtimeWorkSyncMocks.notifyMainRuntimeWorkChanged.mockRejectedValueOnce(
          new Error('work list notification unavailable')
        )
      }

      await userEvent.click(screen.getByTestId('execution-queue-cancel'))

      await waitFor(() => expect(cancelRuntimeTask).toHaveBeenCalledExactlyOnceWith(address))
      expect(getRuntimeConversationQueuePaused(address)).toBe(true)
      expect(getRuntimeConversationQueuedMessages(address)).toEqual(queuedMessages)
      runtimeRunning = false
      await userEvent.click(screen.getByText('refresh work lists'))
      await waitFor(() =>
        expect(screen.getByTestId('runtime-running-task-ids')).toHaveTextContent('none')
      )
      expect(sendRuntimeMessage).not.toHaveBeenCalled()

      await act(async () => {
        if (outcome === 'transport') cancellation.reject(new Error('executor unavailable'))
        else {
          cancellation.resolve({
            accepted: outcome !== 'rejected',
            taskId: address.taskId,
            ...(outcome === 'rejected' ? { error: 'stop rejected' } : {}),
          })
        }
      })

      await waitFor(() =>
        expect(screen.getByTestId('execution-queue-cancel-result')).toHaveTextContent(
          outcome === 'accepted' ? 'completed' : 'failed'
        )
      )
      const shouldStayPaused =
        initiallyPaused || outcome === 'accepted' || outcome === 'notify-failed'
      expect(getRuntimeConversationQueuePaused(address)).toBe(shouldStayPaused)
      if (shouldStayPaused) {
        expect(sendRuntimeMessage).not.toHaveBeenCalled()
        expect(getRuntimeConversationQueuedMessages(address)).toEqual(queuedMessages)
      } else {
        await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
        expect(sendRuntimeMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({
            address,
            message: queuedMessages[0].content,
            clientUserMessageId: queuedMessages[0].id,
          })
        )
      }
      expect(screen.getByTestId('follow-up-current-runtime-task')).toHaveTextContent(
        'device-1:runtime-b'
      )
      expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement()
    }
  )

  test('drains the preserved queue when a manual turn settles before React commits', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              available: true,
              workspacePath: '/workspace/project-alpha',
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              available: true,
              workspacePath: '/workspace/project-alpha',
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: false,
                  status: 'cancelled',
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    let runtimeRunning = true
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const cancelRuntimeTask = vi.fn().mockImplementation(() => {
      runtimeRunning = false
      return Promise.resolve({
        accepted: true,
        taskId: 'runtime-a',
      })
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(runtimeRunning ? runningRuntimeWork : idleRuntimeWork)
        ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
      cancelRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'active-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    await userEvent.click(screen.getByTestId('capture-busy-follow-up-resume'))
    await userEvent.click(screen.getByText('stop current response'))
    await waitFor(() => expect(cancelRuntimeTask).toHaveBeenCalledTimes(1))
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'active-turn',
        deviceId: 'device-1',
        result: { error: 'cancelled' },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('queued-messages-paused')).toHaveTextContent('paused')
    )
    await waitFor(() => expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('idle'))

    await userEvent.click(screen.getByText('resume queue with manual input'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        message: '手动消息',
      })
    )
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    expect(screen.getByTestId('queued-messages-paused')).toHaveTextContent('paused')

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'manual-turn',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('queued-messages-paused')).toHaveTextContent('paused')

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: 'manual-turn',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('queued-messages-paused')).toHaveTextContent('running')
    )
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(sendRuntimeMessage.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        message: '继续修',
      })
    )
  })

  test('clears a queued message when its turn starts before the send request resolves', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const queuedSend = deferred<{ accepted: boolean; taskId: string }>()
    const sendRuntimeMessage = vi.fn().mockReturnValue(queuedSend.promise)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  deviceId: 'device-1',
                  available: true,
                  workspacePath: '/workspace/project-alpha',
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: false,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await waitFor(() => expect(streamHandlers.onChatStart).toBeDefined())
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await act(async () => {
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        deviceId: 'device-1',
        itemId: 'assistant-102',
        offset: 0,
        content: '已经继续修了',
      })
    })
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')

    await act(async () => {
      queuedSend.resolve({
        accepted: true,
        taskId: 'runtime-a',
      })
      await queuedSend.promise
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toBeEmptyDOMElement())
    expect(screen.getByTestId('follow-up-messages')).toHaveTextContent(
      'user:继续修|assistant:已经继续修了'
    )
  })

  test('edits queued runtime messages back into the composer', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await userEvent.click(screen.getByText('edit first queued'))

    expect(screen.getByTestId('composer-input')).toHaveTextContent('继续修')
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('')
  })

  test.each(['codex', 'claude_code'] as const)('gates native guidance (%s)', async runtime => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guidanceResult = deferred<RuntimeGuidanceResponse>()
    const guideRuntimeTask = vi.fn().mockReturnValue(guidanceResult.promise)
    const cancelRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime,
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime,
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
      cancelRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        itemId: 'assistant-before-guidance',
        content: 'before ',
        offset: 0,
        deviceId: 'device-1',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
        'first message|working\n\nbefore '
      )
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    const queuedMessageId = screen.getByTestId('queued-message-ids').textContent
    await userEvent.click(screen.getByText('guide first queued'))

    if (runtime === 'claude_code') {
      expect(guideRuntimeTask).not.toHaveBeenCalled()
      expect(cancelRuntimeTask).not.toHaveBeenCalled()
      expect(sendRuntimeMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
      return
    }

    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    expect(guideRuntimeTask).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      message: '继续修',
      clientGuidanceId: expect.stringMatching(/^queued-runtime-pane-/),
    })
    expect(cancelRuntimeTask).not.toHaveBeenCalled()
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    expect(screen.getByTestId('queued-guidance-acceptance')).toHaveTextContent('pending')
    expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
      'first message|working\n\nbefore '
    )
    expect(screen.getByTestId('runtime-open-blocks')).not.toHaveTextContent(
      'tool:conversation_guidance:done'
    )
    expect(screen.getByTestId('guidance-messages')).toHaveTextContent('')

    await act(async () => {
      guidanceResult.resolve({
        accepted: true,
        success: true,
        taskId: 'runtime-a',
        guidanceId: 'queued-runtime-guidance',
        turnId: '019f4c02-df59-71c3-ac19-f1e7cec46069',
      })
    })
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('sending:继续修')
    expect(screen.getByTestId('queued-guidance-acceptance')).toHaveTextContent('accepted')
    expect(screen.getByTestId('runtime-open-blocks')).not.toHaveTextContent(
      'tool:conversation_guidance:done'
    )

    await act(async () => {
      streamHandlers.onGuidanceApplied?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        guidanceId: 'raw-guidance-item',
        clientGuidanceId: queuedMessageId ?? undefined,
        message: '继续修',
        appliedAtMs: Date.now(),
      })
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
    expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
      'first message|working\n\nbefore |继续修|'
    )
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent(
      'tool:conversation_guidance:done'
    )
    expect(screen.getByTestId('runtime-open-message-ids')).toHaveTextContent(queuedMessageId ?? '')

    await act(async () => {
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        itemId: 'assistant-after-guidance',
        content: 'after',
        offset: 0,
        deviceId: 'device-1',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
        'first message|working\n\nbefore |继续修|after'
      )
    )
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent(
      'tool:conversation_guidance:done'
    )
    await act(async () => {
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        itemId: 'assistant-after-guidance',
        content: ' more',
        offset: 5,
        deviceId: 'device-1',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('after more')
    )
    expect(screen.getByTestId('runtime-content-truncation')).not.toHaveTextContent('truncated')

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'before after more' },
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
        'first message|working\n\nbefore |继续修|after more'
      )
    )
    expect(screen.getByTestId('runtime-open-blocks')).toHaveTextContent(
      'tool:conversation_guidance:done'
    )
  })

  test('sends a busy goal message as guidance when requested by submit options', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guideRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      success: true,
      taskId: 'runtime-a',
      guidanceId: 'shortcut-runtime-guidance',
    })
    const setRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ objective: '继续修', status: 'active' }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
      setRuntimeGoal,
    })
    const uploadLocalAttachmentToCloud = vi
      .fn()
      .mockResolvedValue(createImageAttachment({ id: 46 }))
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      attachmentApi: {
        uploadAttachment: vi.fn(),
        uploadLocalAttachmentToCloud,
      },
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up goal'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('add local image attachment'))
    await userEvent.click(screen.getByTestId('capture-idle-follow-up-send'))
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('send follow-up as guidance'))
    const queuedMessageId = screen.getByTestId('queued-message-ids').textContent

    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    expect(setRuntimeGoal).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      objective: '继续修',
      status: 'active',
    })
    await act(async () => {
      streamHandlers.onGuidanceApplied?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        guidanceId: 'raw-guidance-item',
        clientGuidanceId: queuedMessageId ?? undefined,
        message: '继续修',
        appliedAtMs: Date.now(),
      })
    })
    expect(guideRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '继续修',
        attachmentIds: [46],
        attachments: [
          expect.objectContaining({
            id: 46,
            filename: 'photo.png',
            mime_type: 'image/png',
          }),
        ],
      })
    )
    expect(uploadLocalAttachmentToCloud).toHaveBeenCalledWith(
      expect.objectContaining({
        local_path: LOCAL_IMAGE_ATTACHMENT_PATH,
        mime_type: 'image/png',
      })
    )
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('')
    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-goal-flags')).toHaveTextContent('goal:继续修')
    expect(screen.getByTestId('runtime-open-message-ids')).toHaveTextContent('queued-runtime-pane-')
  })

  test('starts a queued Goal turn after the active response settles', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const goalLoad = deferred<RuntimeGoalGetResponse>()
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const setRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ objective: '继续修', status: 'active' }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                      continuable: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      }),
      getRuntimeGoal: vi.fn().mockReturnValue(goalLoad.promise),
      sendRuntimeMessage,
      setRuntimeGoal,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up goal'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')
    )
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(setRuntimeGoal).not.toHaveBeenCalled()
    expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('busy')
    expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('继续修')

    await act(async () => {
      goalLoad.resolve({
        accepted: true,
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        goal: null,
      })
      await goalLoad.promise
    })
    expect(screen.getByTestId('runtime-goal-objective')).toHaveTextContent('继续修')

    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      initialGoal: expect.objectContaining({
        objective: '继续修',
        status: 'active',
      }),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
    })
    expect(screen.getByTestId('follow-up-pane-busy')).toHaveTextContent('busy')
  })

  test('suppresses an in-flight guidance after interrupt-and-send replaces it', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const guidanceResult = deferred<RuntimeGuidanceResponse>()
    const guideRuntimeTask = vi.fn().mockReturnValue(guidanceResult.promise)
    const sendRuntimeMessage = vi.fn().mockResolvedValue({ accepted: true, taskId: 'runtime-a' })
    const interruptResult = deferred<{ accepted: boolean; taskId: string }>()
    const interruptAndSendRuntimeMessage = vi.fn().mockReturnValue(interruptResult.promise)
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
          },
        ],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
      interruptAndSendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await userEvent.click(screen.getByText('guide first queued'))
    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    const interruptedGuidanceId = screen.getByTestId('queued-message-ids').textContent ?? ''

    await userEvent.click(screen.getByTestId('queued-interrupt-and-send-first'))
    await waitFor(() => expect(interruptAndSendRuntimeMessage).toHaveBeenCalledTimes(1))

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '102',
        itemId: 'assistant-replacement',
        content: 'replacement',
        offset: 0,
        deviceId: 'device-1',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages').textContent).toBe(
        'first message|working||继续修|replacement'
      )
    )

    await act(async () => {
      streamHandlers.onGuidanceApplied?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        guidanceId: 'raw-guidance-item',
        message: '继续修',
        appliedAtMs: Date.now(),
      })
    })
    expect(
      getRuntimeConversationMessages({
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      })
    ).not.toContainEqual(
      expect.objectContaining({
        id: interruptedGuidanceId,
        runtimeGuidance: true,
      })
    )

    await act(async () => {
      interruptResult.resolve({ accepted: true, taskId: 'runtime-a' })
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))

    await act(async () => {
      guidanceResult.resolve({
        accepted: true,
        success: true,
        taskId: 'runtime-a',
        guidanceId: 'raw-guidance-item',
      })
    })

    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
  })

  test('restores code comments when interrupt-and-send fails', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const interruptAndSendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: false,
      success: false,
      error: 'interrupt failed',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'claude_code',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
          },
        ],
      }),
      interruptAndSendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByTestId('follow-up-add-code-comment'))
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    expect(screen.getByTestId('code-comment-context-count')).toHaveTextContent('0')

    await userEvent.click(screen.getByTestId('queued-interrupt-and-send-first'))

    await waitFor(() => expect(interruptAndSendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('composer-input')).toHaveTextContent('继续修')
    expect(screen.getByTestId('code-comment-context-count')).toHaveTextContent('1')
  })

  test.each([
    ['no active turn to guide', i18n.t('operation_errors.guidance_turn_ended')],
    ['Turn not found', i18n.t('operation_errors.guidance_turn_ended')],
    ['provider rejected guidance', i18n.t('operation_errors.guidance')],
  ])('marks queued guidance failed with its reason: %s', async (error, expected) => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guideRuntimeTask = vi.fn().mockResolvedValue({
      accepted: false,
      success: false,
      error,
    })
    const cancelRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
          },
        ],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
      cancelRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await userEvent.click(screen.getByText('guide first queued'))

    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    expect(cancelRuntimeTask).not.toHaveBeenCalled()
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('failed:继续修')
    )
    expect(screen.getByTestId('queued-errors')).toHaveTextContent(expected)
    expect(screen.getByTestId('queued-notices')).not.toHaveTextContent('正在引导当前对话')
  })

  test('sends failed queued work directly when the active turn is unavailable', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValueOnce(false).mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guideRuntimeTask = vi.fn().mockResolvedValue({
      accepted: false,
      success: false,
      taskId: 'runtime-a',
      error: 'no active turn to guide',
      code: 'no_active_turn',
    })
    const executorRunning = true
    let turnRunning = true
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockImplementation(() =>
        Promise.resolve(
          createRuntimeWork({
            projects: [
              {
                project: { id: 7, name: 'Wegent' },
                deviceWorkspaces: [
                  {
                    id: 22,
                    projectId: 7,
                    deviceId: 'device-1',
                    deviceName: 'Project Device',
                    deviceStatus: 'online',
                    workspacePath: '/workspace/project-alpha',
                    mapped: true,
                    available: true,
                    tasks: [
                      {
                        taskId: 'runtime-a',
                        workspacePath: '/workspace/project-alpha',
                        title: 'Runtime A',
                        runtime: 'codex',
                        running: executorRunning,
                      },
                    ],
                  },
                ],
              },
            ],
            totalTasks: 1,
          })
        )
      ),
      getRuntimeTranscript: vi.fn().mockImplementation(() =>
        Promise.resolve({
          taskId: 'runtime-a',
          workspacePath: '/workspace/project-alpha',
          runtime: 'codex',
          running: turnRunning,
          messages: [
            { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
            {
              id: 'runtime-a:assistant:1',
              role: 'assistant',
              content: turnRunning ? 'working' : 'done',
              status: turnRunning ? 'streaming' : 'done',
              subtaskId: '101',
            },
          ],
        })
      ),
      sendRuntimeMessage,
      guideRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbenchWithLifecycleCoordinator(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('queued:继续修')

    turnRunning = false
    await act(async () => {
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        result: { value: 'done' },
      })
    })
    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('queued-messages')).toHaveTextContent('failed:继续修')
    )
    expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')

    await userEvent.click(screen.getByText('guide first queued'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(2))
    expect(guideRuntimeTask).not.toHaveBeenCalled()
    expect(sendRuntimeMessage).toHaveBeenLastCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
    })
    await waitFor(() => expect(screen.getByTestId('queued-messages')).toHaveTextContent(''))
  })

  test('pauses an active task goal before cancelling while goal details are loading', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: true,
                  goalStatus: 'active',
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: false,
                  status: 'cancelled',
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    let runtimeRunning = true
    const listRuntimeWork = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(runtimeRunning ? runningRuntimeWork : idleRuntimeWork)
      )
    const cancelRuntimeTask = vi.fn().mockImplementation(() => {
      expect(setRuntimeGoal).toHaveBeenCalledWith({
        address: {
          deviceId: 'device-1',
          workspacePath: '/workspace/project-alpha',
          taskId: 'runtime-a',
        },
        status: 'paused',
      })
      runtimeRunning = false
      streamHandlers.onChatError?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        type: 'cancelled',
        error: 'Interrupted',
      })
      return Promise.resolve({
        accepted: true,
        taskId: 'runtime-a',
      })
    })
    const setRuntimeGoal = vi.fn().mockResolvedValue({
      accepted: true,
      goal: createRuntimeGoal({ status: 'paused' }),
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [
          { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
          {
            id: 'runtime-a:assistant:1',
            role: 'assistant',
            content: 'working',
            status: 'streaming',
            subtaskId: '101',
          },
        ],
      }),
      cancelRuntimeTask,
      getRuntimeGoal: vi.fn().mockReturnValue(new Promise(() => undefined)),
      setRuntimeGoal,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Chat',
        deviceId: 'device-1',
      })
    })
    await waitFor(() => expect(runtimeWorkApi.getRuntimeGoal).toHaveBeenCalledTimes(1))
    const listCallsBeforeCancel = listRuntimeWork.mock.calls.length
    await userEvent.click(screen.getByText('stop current response'))

    await waitFor(() => expect(cancelRuntimeTask).toHaveBeenCalledTimes(1))
    expect(cancelRuntimeTask).toHaveBeenCalledWith({
      deviceId: 'device-1',
      workspacePath: '/workspace/project-alpha',
      taskId: 'runtime-a',
    })
    await waitFor(() =>
      expect(setRuntimeGoal).toHaveBeenCalledWith({
        address: {
          deviceId: 'device-1',
          workspacePath: '/workspace/project-alpha',
          taskId: 'runtime-a',
        },
        status: 'paused',
      })
    )
    await waitFor(() =>
      expect(listRuntimeWork.mock.calls.length).toBeGreaterThan(listCallsBeforeCancel)
    )
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')
    )
    await waitFor(() =>
      expect(screen.getByTestId('runtime-message-statuses')).not.toHaveTextContent(
        'assistant:streaming'
      )
    )
  })

  test('marks a pending turn stopped only after its native cancellation event', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    let runtimeRunning = false
    const idleRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: false,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const runningRuntimeWork = createRuntimeWork({
      projects: [
        {
          project: { id: 7, name: 'Wegent' },
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Runtime A',
                  runtime: 'codex',
                  running: true,
                },
              ],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
    const listRuntimeWork = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(runtimeRunning ? runningRuntimeWork : idleRuntimeWork)
      )
    const sendRuntimeMessage = vi.fn().mockImplementation(() => {
      runtimeRunning = true
      return Promise.resolve({
        accepted: true,
        taskId: 'runtime-a',
      })
    })
    const cancellation = deferred<{ accepted: boolean; taskId: string }>()
    const cancelRuntimeTask = vi.fn().mockImplementation(async () => {
      const response = await cancellation.promise
      runtimeRunning = false
      return response
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork,
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
      cancelRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: { subscribe } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('runtime-message-statuses')).not.toHaveTextContent('assistant:')
    expect(screen.queryByTestId('assistant-stopped-notice')).not.toBeInTheDocument()

    await userEvent.click(screen.getByText('stop current response'))

    await waitFor(() => expect(cancelRuntimeTask).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('assistant-stopped-notice')).not.toBeInTheDocument()

    cancellation.resolve({
      accepted: true,
      taskId: 'runtime-a',
    })
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('idle')
    )
    expect(screen.queryByTestId('assistant-stopped-notice')).not.toBeInTheDocument()
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: 'native-cancelled-turn',
        deviceId: 'device-1',
        shellType: 'Codex',
      })
      streamHandlers.onChatError?.({
        taskId: 'runtime-a',
        subtaskId: 'native-cancelled-turn',
        deviceId: 'device-1',
        type: 'cancelled',
        error: 'Interrupted',
      })
    })
    await waitFor(() => expect(screen.getByTestId('assistant-stopped-notice')).toBeInTheDocument())
    expect(screen.getByTestId('assistant-stopped-notice')).toHaveTextContent('已停止')
  })

  test.each([false, true])(
    'sends a recovering Goal follow-up without a guidance turn (running=%s)',
    async running => {
      const work = createRuntimeWork()
      Object.assign(work.projects[0].deviceWorkspaces[0].tasks[0], {
        runtime: 'codex',
        running,
        goalStatus: 'active',
        goalExecutionStatus: 'recovering',
      })
      const api = createRuntimeWorkApiMock({
        listRuntimeWork: vi.fn().mockResolvedValue(work),
        getRuntimeGoal: vi.fn().mockResolvedValue({
          accepted: true,
          goal: createRuntimeGoal({ status: 'active' }),
        }),
        getRuntimeTranscript: vi.fn().mockResolvedValue({
          taskId: 'runtime-a',
          workspacePath: '/workspace/project-alpha',
          runtime: 'codex',
          messages: [],
        }),
      })
      renderWorkbench(
        <>
          <RuntimeOpenProbe />
          <FollowUpProbe />
        </>,
        createWorkbenchServices({ runtimeWorkApi: api as WorkbenchServices['runtimeWorkApi'] })
      )
      await userEvent.click(await screen.findByText('open runtime a'))
      await waitFor(() =>
        expect(screen.getByTestId('current-runtime-task-running')).toHaveTextContent('running')
      )
      await userEvent.click(screen.getByText('set follow-up'))
      await userEvent.click(screen.getByTestId('capture-idle-follow-up-send'))
      await userEvent.click(screen.getByText('send follow-up as guidance'))
      await waitFor(() => expect(api.sendRuntimeMessage).toHaveBeenCalledTimes(1))
      expect(api.guideRuntimeTask).not.toHaveBeenCalled()
    }
  )

  test('sends queued guidance through native runtime guidance without DB task context', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const guideRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      success: true,
      taskId: 'runtime-a',
      guidanceId: 'queued-runtime-guidance',
    })
    const cancelRuntimeTask = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-a',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Runtime A',
                      runtime: 'codex',
                      running: true,
                    },
                  ],
                },
              ],
            },
          ],
          totalTasks: 1,
        })
      ),
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
      guideRuntimeTask,
      cancelRuntimeTask,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
    })
    await userEvent.click(screen.getByText('set ls follow-up'))
    await userEvent.click(screen.getByText('send follow-up'))
    await userEvent.click(screen.getByText('guide first queued'))
    const queuedMessageId = screen.getByTestId('queued-message-ids').textContent

    await waitFor(() => expect(guideRuntimeTask).toHaveBeenCalledTimes(1))
    expect(guideRuntimeTask).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      message: '执行ls',
      clientGuidanceId: expect.stringMatching(/^queued-runtime-pane-/),
    })
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent('执行ls')
    await act(async () => {
      streamHandlers.onGuidanceApplied?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        deviceId: 'device-1',
        guidanceId: 'raw-guidance-item',
        clientGuidanceId: queuedMessageId ?? undefined,
        message: '执行ls',
        appliedAtMs: Date.now(),
      })
    })
    expect(cancelRuntimeTask).not.toHaveBeenCalled()
    expect(sendRuntimeMessage).not.toHaveBeenCalled()
    expect(screen.getByTestId('queued-messages')).toHaveTextContent('')
    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('执行ls')
    expect(screen.getByTestId('queued-errors')).not.toHaveTextContent('当前回复缺少引导上下文')
    expect(screen.getByTestId('guidance-messages')).toHaveTextContent('')
  })

  test('sends image attachments with current runtime task follow-up messages', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('add image attachment'))
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('1')
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('runtime-attachment-count')).toHaveTextContent('0')
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
      attachmentIds: [45],
    })
    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('继续修')
    expect(screen.getByTestId('runtime-open-error')).toHaveTextContent('')
  })

  test('uploads local image attachments before cloud runtime task follow-up messages', async () => {
    const sendRuntimeMessage = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'runtime-a',
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-a',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
      }),
      sendRuntimeMessage,
    })
    const uploadLocalAttachmentToCloud = vi
      .fn()
      .mockResolvedValue(createImageAttachment({ id: 46 }))
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      attachmentApi: {
        uploadAttachment: vi.fn(),
        uploadLocalAttachmentToCloud,
      },
    })

    renderWorkbench(
      <>
        <RuntimeOpenProbe />
        <FollowUpProbe />
      </>,
      services
    )

    await userEvent.click(await screen.findByText('open runtime a'))
    await waitFor(() =>
      expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent('first message')
    )
    await userEvent.click(screen.getByText('set follow-up'))
    await userEvent.click(screen.getByText('add local image attachment'))
    await userEvent.click(screen.getByText('send follow-up'))

    await waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledTimes(1))
    expect(uploadLocalAttachmentToCloud).toHaveBeenCalledWith(
      expect.objectContaining({
        id: -45,
        filename: 'photo.png',
        local_path: LOCAL_IMAGE_ATTACHMENT_PATH,
      })
    )
    expect(sendRuntimeMessage).toHaveBeenCalledWith({
      address: {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'runtime-a',
      },
      clientUserMessageId: expect.any(String),
      message: '继续修',
      modelOptions: { collaborationMode: 'default' },
      attachmentIds: [46],
      attachments: [
        expect.objectContaining({
          id: 46,
          filename: 'photo.png',
          mime_type: 'image/png',
        }),
      ],
    })
  })

  test('loads local skills without discovering global Codex apps', async () => {
    setElectronRuntime()
    localExecutorMocks.requestLocalExecutor.mockImplementation(
      async (method: string, params?: unknown) => {
        if (method === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
        if (method === 'runtime.tasks.list') {
          return { projects: [], chats: [], totalTasks: 0 }
        }
        if (
          method === 'codex.app_server_request' &&
          params &&
          typeof params === 'object' &&
          (params as { method?: unknown }).method === 'skills/list'
        ) {
          return {
            data: [
              {
                cwd: '/workspace/runtime-device',
                skills: [
                  {
                    name: 'env-context',
                    description: 'Environment facts',
                    path: '/Users/crystal/.codex/skills/env-context/SKILL.md',
                    scope: 'user',
                    enabled: true,
                  },
                ],
                errors: [],
              },
            ],
          }
        }
        if (
          method === 'codex.app_server_request' &&
          params &&
          typeof params === 'object' &&
          (params as { method?: unknown }).method === 'app/list'
        ) {
          return {
            data: [
              {
                id: 'google-calendar',
                name: 'Google Calendar',
                description: 'Manage calendar events',
                isAccessible: true,
                isEnabled: true,
              },
            ],
            nextCursor: null,
          }
        }
        if (
          method === 'codex.app_server_request' &&
          (params as { method?: string })?.method === 'plugin/installed'
        )
          return { marketplaces: [] }
        if (
          method === 'codex.app_server_request' &&
          (params as { method?: string })?.method === 'plugin/list'
        )
          return { marketplaces: [] }
        return {}
      }
    )
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi
          .fn()
          .mockResolvedValue([
            createDevice({ device_id: 'device-1', name: 'Default Device' }),
            createDevice({ id: 2, device_id: 'runtime-device', name: 'Runtime Device' }),
          ]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: createRuntimeWorkApiMock({
        getRuntimeTranscript: vi.fn(async (address: RuntimeTaskAddress) => ({
          taskId: address.taskId,
          workspacePath: address.workspacePath,
          runtime: 'codex',
          messages: [],
        })),
      }) as WorkbenchServices['runtimeWorkApi'],
    })

    const skillSources: unknown[] = []
    let refreshPromise: Promise<void> | undefined
    const skillsPort = createRef<{
      listLocalSkills: unknown
      refreshWorkLists: () => Promise<void>
    }>()
    const SkillsSourceProbe = forwardRef(function SkillsSourceProbe(
      _props,
      ref: React.ForwardedRef<NonNullable<typeof skillsPort.current>>
    ) {
      const workbench = useWorkbench()
      useImperativeHandle(
        ref,
        () => ({
          listLocalSkills: workbench.projectChat.listLocalSkills,
          refreshWorkLists: workbench.refreshWorkLists,
        }),
        [workbench.projectChat.listLocalSkills, workbench.refreshWorkLists]
      )
      return (
        <button
          type="button"
          data-testid="refresh-skills-work-lists"
          onClick={() => {
            refreshPromise = skillsPort.current!.refreshWorkLists()
          }}
        >
          refresh skill work lists
        </button>
      )
    })
    renderWorkbench(
      <>
        <RuntimeTaskSkillsProbe />
        <SkillsSourceProbe ref={skillsPort} />
      </>,
      services
    )

    await userEvent.click(screen.getByText('open runtime skill task'))
    await waitFor(() =>
      expect(services.runtimeWorkApi?.getRuntimeTranscript).toHaveBeenCalledWith(
        {
          deviceId: 'runtime-device',
          workspacePath: '/workspace/runtime-device',
          taskId: 'runtime-skill-task',
          limit: 5,
        },
        { signal: expect.any(AbortSignal) }
      )
    )

    await userEvent.click(screen.getByText('list local skills'))

    await waitFor(() => {
      expect(localExecutorMocks.requestLocalExecutor).toHaveBeenCalledWith(
        'codex.app_server_request',
        {
          method: 'skills/list',
          params: {
            cwds: ['/workspace/runtime-device'],
            forceReload: true,
          },
        }
      )
    })

    skillSources.push(skillsPort.current!.listLocalSkills)
    const skillSource = skillSources.at(-1)
    const previousRuntimeReads = vi.mocked(services.runtimeWorkApi!.listRuntimeWork!).mock.calls
      .length
    await userEvent.click(screen.getByTestId('refresh-skills-work-lists'))
    await act(async () => {
      await refreshPromise
    })
    await waitFor(() =>
      expect(services.runtimeWorkApi!.listRuntimeWork).toHaveBeenCalledTimes(
        previousRuntimeReads + 1
      )
    )
    skillSources.push(skillsPort.current!.listLocalSkills)
    expect(skillSources.at(-1)).toBe(skillSource)

    await userEvent.click(screen.getByText('list local apps'))

    await waitFor(() =>
      expect(screen.getByTestId('composer-apps-result')).toHaveTextContent(/^loaded:$/)
    )
    expect(
      localExecutorMocks.requestLocalExecutor.mock.calls.some(
        ([method, params]) =>
          method === 'codex.app_server_request' &&
          (params as { method?: string }).method === 'app/list'
      )
    ).toBe(false)
  })

  test('ignores stream events from a previously selected runtime task', async () => {
    let streamHandlers: ChatStreamHandlers = {}
    const subscribe = vi.fn((handlers: ChatStreamHandlers) => {
      if (hasRuntimeStreamHandler(handlers)) streamHandlers = handlers
      return vi.fn()
    })
    const runtimeWorkApi = createRuntimeWorkApiMock({
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-b',
        workspacePath: '/workspace/project-alpha',
        runtime: 'claude_code',
        messages: [],
      }),
    })
    const services = createWorkbenchServices({
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
      chatStream: {
        subscribe,
      } as unknown as WorkbenchServices['chatStream'],
    })

    renderWorkbench(<RuntimeOpenProbe />, services)

    await userEvent.click(await screen.findByText('open runtime b'))
    await waitFor(() =>
      expect(screen.getByTestId('current-runtime-task-address')).toHaveTextContent(
        'device-1:runtime-b'
      )
    )

    await act(async () => {
      streamHandlers.onChatStart?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        itemId: 'stale-runtime-a-message',
        content: 'stale runtime a output',
        offset: 0,
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: 'runtime-a',
        subtaskId: '101',
        offset: 0,
        result: { value: 'stale runtime a output' },
        deviceId: 'device-1',
      })
      streamHandlers.onChatStart?.({
        taskId: 'runtime-b',
        subtaskId: '102',
        shellType: 'Codex',
        deviceId: 'device-1',
      })
      streamHandlers.onChatChunk?.({
        taskId: 'runtime-b',
        subtaskId: '102',
        itemId: 'current-runtime-b-message',
        content: 'current runtime b output',
        offset: 0,
        deviceId: 'device-1',
      })
      streamHandlers.onChatDone?.({
        taskId: 'runtime-b',
        subtaskId: '102',
        offset: 0,
        result: { value: 'current runtime b output' },
        deviceId: 'device-1',
      })
    })

    expect(screen.getByTestId('runtime-open-messages')).toHaveTextContent(
      'current runtime b output'
    )
    expect(screen.getByTestId('runtime-open-messages')).not.toHaveTextContent(
      'stale runtime a output'
    )
  })

  test('shows pending message in blank split pane while prepareRuntimeModel is blocked and handles cancellation, failure, and handoff', async () => {
    let prepareDeferred = deferred<boolean>()
    const prepareRuntimeModel = vi.fn(() => prepareDeferred.promise)
    const createRuntimeTask = vi.fn(async request => ({
      accepted: true,
      deviceId: 'device-1',
      taskId: request.taskId,
      workspacePath: '/workspace/project-alpha',
      runtime: 'codex' as const,
    }))
    const runtimeWorkApi = createRuntimeWorkApiMock({
      prepareRuntimeModel,
      createRuntimeTask,
      getRuntimeTranscript: vi.fn().mockResolvedValue({
        taskId: 'runtime-left',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
        messages: [],
      }),
      listRuntimeWork: vi.fn().mockResolvedValue(
        createRuntimeWork({
          projects: [
            {
              project: { id: 7, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  projectId: 7,
                  deviceId: 'device-1',
                  deviceName: 'Project Device',
                  deviceStatus: 'online',
                  workspacePath: '/workspace/project-alpha',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-left',
                      workspacePath: '/workspace/project-alpha',
                      title: 'Left active task',
                      runtime: 'codex',
                      running: false,
                      continuable: true,
                    },
                  ],
                },
              ],
              totalTasks: 1,
            },
          ],
        })
      ),
    })
    const services = createWorkbenchServices({
      deviceApi: {
        listDevices: vi.fn().mockResolvedValue([createDevice({ device_type: 'local' })]),
      } as Partial<WorkbenchServices['deviceApi']> as WorkbenchServices['deviceApi'],
      runtimeWorkApi: runtimeWorkApi as WorkbenchServices['runtimeWorkApi'],
    })

    function SplitBlankPrepareProbe() {
      const workbench = useWorkbench()
      const leftTask: RuntimeTaskAddress = {
        deviceId: 'device-1',
        taskId: 'runtime-left',
        workspacePath: '/workspace/project-alpha',
        runtime: 'codex',
      }
      const leftPane = useWorkbenchPaneSession({
        currentRuntimeTask: leftTask,
        scopeKey: 'runtime:device-1:runtime-left',
        debugSnapshotEnabled: false,
      })
      const blankPane = useWorkbenchPaneSession({
        currentRuntimeTask: null,
        scopeKey: 'blank:1',
        debugSnapshotEnabled: false,
      })
      return (
        <div>
          <span data-testid="left-messages">
            {leftPane.messages.map(m => `${m.id}:${m.status}:${m.content}`).join('|')}
          </span>
          <span data-testid="left-error">{leftPane.error ?? ''}</span>
          <span data-testid="blank-messages">
            {blankPane.messages.map(m => `${m.status}:${m.content}`).join('|')}
          </span>
          <span data-testid="blank-message-ids">{blankPane.messages.map(m => m.id).join('|')}</span>
          <span data-testid="blank-sending">{blankPane.sending ? 'sending' : 'idle'}</span>
          <span data-testid="blank-waiting">
            {blankPane.waitingForAssistant ? 'waiting' : 'idle'}
          </span>
          <span data-testid="blank-input">{blankPane.getInput()}</span>
          <span data-testid="blank-error">{blankPane.error ?? ''}</span>
          <button
            type="button"
            onClick={() => {
              void workbench.openRuntimeTask(leftTask)
            }}
          >
            open left task
          </button>
          <button type="button" onClick={() => workbench.selectStandaloneDevice('device-1')}>
            select device
          </button>
          <button type="button" onClick={() => blankPane.setInput('Blank prompt during prepare')}>
            set blank input
          </button>
          <button
            type="button"
            onClick={() => {
              blankPane.setInput('Newer blank draft while blocked')
              blankPane.onDraftEdit()
            }}
          >
            edit newer blank draft
          </button>
          <button type="button" onClick={() => void blankPane.send()}>
            send blank
          </button>
        </div>
      )
    }

    renderWorkbench(<SplitBlankPrepareProbe />, services)
    await waitFor(() => expect(runtimeWorkApi.listRuntimeWork).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByText('select device'))
    await userEvent.click(screen.getByText('open left task'))
    await waitFor(() => expect(runtimeWorkApi.getRuntimeTranscript).toHaveBeenCalled())

    // 1. Blocked prepareRuntimeModel: draft clears, pending message is immediately visible in blank pane.
    await userEvent.click(screen.getByText('set blank input'))
    await userEvent.click(screen.getByText('send blank'))
    await waitFor(() => expect(prepareRuntimeModel).toHaveBeenCalledTimes(1))
    expect(createRuntimeTask).not.toHaveBeenCalled()
    expect(screen.getByTestId('blank-input')).toHaveTextContent('')
    expect(screen.getByTestId('blank-sending')).toHaveTextContent('sending')
    expect(screen.getByTestId('blank-waiting')).toHaveTextContent('waiting')
    expect(screen.getByTestId('blank-messages')).toHaveTextContent(
      'pending:Blank prompt during prepare'
    )
    expect(screen.getByTestId('left-messages')).toHaveTextContent('')

    // 2. Cancelled prepareRuntimeModel (false): pending message clears, draft restores, error scopes to blank pane.
    await act(async () => {
      prepareDeferred.resolve(false)
    })
    await waitFor(() => expect(screen.getByTestId('blank-sending')).toHaveTextContent('idle'))
    expect(createRuntimeTask).not.toHaveBeenCalled()
    expect(screen.getByTestId('blank-messages')).toHaveTextContent('')
    expect(screen.getByTestId('blank-waiting')).toHaveTextContent('idle')
    expect(screen.getByTestId('blank-input')).toHaveTextContent('Blank prompt during prepare')
    expect(screen.getByTestId('blank-error').textContent).not.toBe('')
    expect(screen.getByTestId('left-error')).toHaveTextContent('')

    // 3. Rejected prepareRuntimeModel while user edited a newer draft: pending message clears, newer draft preserved.
    prepareDeferred = deferred<boolean>()
    await userEvent.click(screen.getByText('send blank'))
    await waitFor(() => expect(prepareRuntimeModel).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('blank-messages')).toHaveTextContent(
      'pending:Blank prompt during prepare'
    )
    await userEvent.click(screen.getByText('edit newer blank draft'))
    await act(async () => {
      prepareDeferred.reject(new Error('Model catalog sync failed'))
    })
    await waitFor(() => expect(screen.getByTestId('blank-sending')).toHaveTextContent('idle'))
    expect(screen.getByTestId('blank-messages')).toHaveTextContent('')
    expect(screen.getByTestId('blank-input')).toHaveTextContent('Newer blank draft while blocked')
    expect(screen.getByTestId('blank-error')).toHaveTextContent(
      i18n.t('operation_errors.prepare_model')
    )

    // 4. Successful prepareRuntimeModel: hands off same optimistic message id to created task and clears draftMessages.
    prepareDeferred = deferred<boolean>()
    await userEvent.click(screen.getByText('send blank'))
    await waitFor(() => expect(prepareRuntimeModel).toHaveBeenCalledTimes(3))
    const pendingMessageId = screen.getByTestId('blank-message-ids').textContent
    expect(pendingMessageId).toMatch(/^runtime-local-pane-/)
    expect(screen.getByTestId('blank-messages')).toHaveTextContent(
      'pending:Newer blank draft while blocked'
    )
    await act(async () => {
      prepareDeferred.resolve(true)
    })
    await waitFor(() => expect(createRuntimeTask).toHaveBeenCalledTimes(1))
    expect(createRuntimeTask.mock.calls[0]?.[0]?.clientUserMessageId).toBe(pendingMessageId)
    await waitFor(() => expect(screen.getByTestId('blank-sending')).toHaveTextContent('idle'))
    expect(screen.getByTestId('blank-messages')).toHaveTextContent('')
  })
})
