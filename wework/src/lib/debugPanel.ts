import {
  clearRuntimePaneTransitions,
  getRuntimePaneTransitions,
  recordRuntimePaneTransition,
  summarizeRuntimeDisplayItems,
} from './runtimePaneDiagnostics'
import { getIdleTaskSchedulerDiagnostics } from '@/features/idle-tasks/idleTaskScheduler'
import type { RuntimePaneStatus } from '@/features/workbench/runtimePaneStatus'
import type {
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/api'
import type {
  CloudWorkStatus,
  GuidanceWorkbenchMessage,
  QueuedWorkbenchMessage,
  RuntimeSubagentStatus,
  WorkbenchMessage,
  WorkbenchState,
} from '@/types/workbench'
import type {
  RuntimeTaskLifecycleSnapshot,
  RuntimeTaskLifecycleStoreSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'
import {
  getRuntimeTaskLifecycleKey,
  summarizeRuntimeTaskExecution,
} from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskReminderState } from '@/features/workbench/runtimeTaskReminders'

type ConsoleDebug = (...args: unknown[]) => void

export interface DebugLogEntry {
  id: number
  timestamp: string
  args: string[]
}

export interface WorkbenchDebugSnapshot {
  idleTasks: ReturnType<typeof getIdleTaskSchedulerDiagnostics>
  updatedAt: string
  workbench: {
    publishedAt: string
    isBootstrapping: boolean
    error: string | null
    currentProject: WorkbenchState['currentProject']
    currentRuntimeTask: RuntimeTaskAddressDebug | null
    lifecycleCurrentTaskRunning: boolean
    activeLifecycle?: {
      execution: RuntimeTaskLifecycleSnapshot['execution']
      turn: RuntimeTaskLifecycleSnapshot['turn']
      goalStatus: RuntimeTaskLifecycleSnapshot['goalStatus']
      task: ReturnType<typeof summarizeRuntimeTaskExecution>
    } | null
    runningState: RuntimeTaskRunningDebugState
    activeTask: RuntimeTaskSummaryDebug | null
    activeWorkspace: RuntimeDeviceWorkspaceDebug | null
    activeTaskProjectKey: string | null
    runtimeWorkSummary: RuntimeWorkSummary
    lifecycleUnreadTaskCount: number
    visibleUnreadTaskCount: number
    devices: WorkbenchState['devices']
    standaloneDeviceId: string | null
    standaloneWorkspacePath: string | null
    selectedDeviceWorkspaceId: number | null
    composer: WorkbenchComposerDebugSnapshot | null
    cloudWorkStatus: CloudWorkStatus
  } | null
  pane: RuntimePaneDebugSnapshot | null
  logs: DebugLogEntry[]
  logLimit: number
  paneTransitions?: ReturnType<typeof getRuntimePaneTransitions>
}

export interface RuntimePaneDebugSnapshot {
  updatedAt: string
  currentRuntimeTask: RuntimeTaskAddressDebug | null
  status: Omit<RuntimePaneStatus, 'activeAssistantMessage'> & {
    activeAssistantMessage: MessageSummaryItem | null
  }
  messageSummary: MessageSummary
  messageStyleComparison: MessageStyleComparison
  memory: RuntimePaneMemoryDiagnostics
  queuedMessages: QueuedWorkbenchMessage[]
  guidanceMessages: GuidanceWorkbenchMessage[]
  codeCommentContextCount: number
  inputLength: number
  transcript: {
    loading: boolean
    hasMoreBefore: boolean
    loadingMoreBefore: boolean
    beforeCursor: string | null
    turnNavigationCount: number
    loadedRanges: RuntimePaneLoadedRange[]
  }
  subagentStatuses: RuntimeSubagentStatus[]
  goal: unknown
  goalDraftActive: boolean
}

export interface RuntimePaneLoadedRange {
  start: number
  end: number
}

export interface RuntimeTaskRunningDebugState {
  hasCurrentRuntimeTask: boolean
  activeTaskKnown: boolean
  activeTaskRunning: boolean | null
  activeTaskStatus: string | null
}

export interface MessageStyleComparison {
  transcriptLoaded: MessageStyleSample | null
  currentStreaming: MessageStyleSample | null
  fieldDiff: MessageStyleFieldDiff[]
  renderingRules: string[]
}

export interface MessageStyleSample {
  label: string
  id: string
  role: WorkbenchMessage['role']
  status: WorkbenchMessage['status']
  runtimeStatus: WorkbenchMessage['runtimeStatus'] | null
  runtimeMessageIndex: number | null
  subtaskId: string | null
  createdAt: string
  completedAt: string | number | null
  contentPreview: string
  hasVisibleContent: boolean
  blockCount: number
  runningBlockCount: number
  hasFileChanges: boolean
  referenceCount: number
  memoryCitationCount: number
  expectedUi: string[]
}

export interface MessageStyleFieldDiff {
  field: string
  transcriptLoaded: unknown
  currentStreaming: unknown
}

interface RuntimeWorkSummary {
  totalTasks: number
  projectCount: number
  projectWorkspaceCount: number
  chatWorkspaceCount: number
  runningTaskCount: number
}

interface RuntimeTaskAddressDebug {
  deviceId: string
  taskId: string
  threadId?: string | null
  workspacePath?: string | null
  hasRuntimeHandle: boolean
  runtimeHandleKeys: string[]
  runtimeHandleApproxChars: number
  runtimeHandleEstimateTruncated: boolean
}

interface RuntimeTaskSummaryDebug {
  taskId: string
  threadId?: string | null
  workspacePath: string
  workspaceKind?: string | null
  worktreeId?: string | null
  title: string
  runtime: string
  createdAt?: string | number | null
  updatedAt?: string | number | null
  status?: string | null
  modelSelection?: unknown
  hasRuntimeHandle: boolean
  runtimeHandleKeys: string[]
  runtimeHandleApproxChars: number
  runtimeHandleEstimateTruncated: boolean
}

interface RuntimeDeviceWorkspaceDebug {
  deviceId: string
  deviceName?: string | null
  workspacePath: string
  workspaceKind?: string | null
  worktreeId?: string | null
  label?: string | null
  tasks: RuntimeTaskSummaryDebug[]
}

interface WorkbenchComposerDebugSnapshot {
  scopeKey: string
  standaloneChatKey: number
  availableModelNames: string[]
  currentInputLength: number
  scopedInputLengths: Record<string, number>
  attachmentCount: number
  contextUsagePercent?: number
}

interface MessageSummary {
  total: number
  byRole: Record<string, number>
  byStatus: Record<string, number>
  activeAssistantMessage: MessageSummaryItem | null
  lastMessage: MessageSummaryItem | null
}

interface MessageSummaryItem {
  id: string
  role: WorkbenchMessage['role']
  status: WorkbenchMessage['status']
  runtimeStatus: WorkbenchMessage['runtimeStatus'] | null
  runtimeMessageIndex: number | null
  contentLength: number
  displayItems?: ReturnType<typeof summarizeRuntimeDisplayItems>
  blockCount: number
  hasFileChanges: boolean
  referenceCount: number
  memoryCitationCount: number
  generatedImages?: Array<{
    id: string
    status: string
    hasPayload: boolean
    hasWorkspaceSource: boolean
    hasInlineData: boolean
    hasMimeType: boolean
  }>
}

interface RuntimePaneMemoryDiagnostics {
  messages: {
    count: number
    contentChars: number
    blockCount: number
    toolBlockCount: number
    toolOutputApproxChars: number
    renderPayloadApproxChars: number
    attachmentCount: number
    attachmentPathChars: number
    referenceCount: number
    memoryCitationCount: number
    topToolOutputs: RuntimePaneToolOutputDiagnostic[]
  }
  currentRuntimeTask: {
    hasRuntimeHandle: boolean
    runtimeHandleKeys: string[]
    runtimeHandleApproxChars: number
    runtimeHandleEstimateTruncated: boolean
  } | null
  transcript: {
    loadedRangeCount: number
    loadedRanges: RuntimePaneLoadedRange[]
    loadedMessageSlots: number
  }
  dom: {
    messageNodes: number
    processingBlockNodes: number
    codeBlocks: number
  }
}

interface RuntimePaneToolOutputDiagnostic {
  messageId: string
  blockId: string
  toolName: string
  status: string
  approxChars: number
  outputType: string
}

const DEBUG_LOG_LIMIT = 500
const DEBUG_LOG_ARGUMENT_LIMIT = 2000
const DEBUG_LOG_ENTRY_LIMIT = 8000
const MEMORY_ESTIMATE_NODE_LIMIT = 20_000
const TOP_TOOL_OUTPUT_LIMIT = 8
const DEBUG_PANEL_ID = 'wework-debug-panel'
const RUNTIME_MEMORY_DIAGNOSTICS_STORAGE_KEY = 'wework:debug-runtime-memory'
export const DEBUG_SNAPSHOT_INTERVAL_MS = 100

let installed = false
let debugLogSequence = 0
let originalDebug: ConsoleDebug | null = null
let workbenchSnapshot: WorkbenchDebugSnapshot['workbench'] = null
let paneSnapshot: RuntimePaneDebugSnapshot | null = null
type WorkbenchDebugSnapshotInput = {
  state: WorkbenchState
  lifecycle: RuntimeTaskLifecycleStoreSnapshot
  taskReminders: Pick<RuntimeTaskReminderState, 'unreadCount'>
  cloudWorkStatus: CloudWorkStatus
  composer?: WorkbenchComposerDebugSnapshot | null
}
export type RuntimePaneDebugSnapshotInput = Omit<
  RuntimePaneDebugSnapshot,
  'updatedAt' | 'currentRuntimeTask' | 'status'
> & {
  currentRuntimeTask: RuntimeTaskAddress | null
  status: RuntimePaneStatus
}
let workbenchSnapshotProvider: (() => WorkbenchDebugSnapshotInput | null) | null = null
let paneSnapshotProvider: (() => RuntimePaneDebugSnapshotInput | null) | null = null
const debugLogs: DebugLogEntry[] = []
let nextDebugLogIndex = 0
const sanitizedRuntimeWorkspaces = new WeakMap<
  RuntimeDeviceWorkspace,
  RuntimeDeviceWorkspaceDebug
>()

export function installDebugPanelLogCapture() {
  if (installed) return
  installed = true
  originalDebug = console.debug.bind(console)

  console.debug = (...args: unknown[]) => {
    recordDebugLog(args)
    originalDebug?.(...args)
  }
}

function buildWorkbenchDebugSnapshot({
  state,
  lifecycle,
  taskReminders,
  cloudWorkStatus,
  composer = null,
}: WorkbenchDebugSnapshotInput): NonNullable<WorkbenchDebugSnapshot['workbench']> {
  const activeWorkspace = findRuntimeWorkspace(state.runtimeWork, state.currentRuntimeTask)
  const activeTask =
    activeWorkspace?.tasks.find(task => task.taskId === state.currentRuntimeTask?.taskId) ?? null
  const activeLifecycle = state.currentRuntimeTask
    ? lifecycle.tasks.get(getRuntimeTaskLifecycleKey(state.currentRuntimeTask))
    : null
  const lifecycleCurrentTaskRunning = activeLifecycle?.derived.isRunning ?? false
  return {
    publishedAt: new Date().toISOString(),
    isBootstrapping: state.isBootstrapping,
    error: state.error,
    currentProject: state.currentProject,
    currentRuntimeTask: sanitizeRuntimeTaskAddress(state.currentRuntimeTask),
    lifecycleCurrentTaskRunning,
    activeLifecycle: activeLifecycle
      ? {
          execution: activeLifecycle.execution,
          turn: activeLifecycle.turn,
          goalStatus: activeLifecycle.goalStatus,
          task: summarizeRuntimeTaskExecution(activeLifecycle.task),
        }
      : null,
    runningState: {
      hasCurrentRuntimeTask: Boolean(state.currentRuntimeTask),
      activeTaskKnown: activeLifecycle?.execution.known ?? false,
      activeTaskRunning: activeLifecycle?.derived.isRunning ?? null,
      activeTaskStatus: activeTask?.status ?? null,
    },
    activeTask: sanitizeRuntimeTaskSummary(activeTask),
    activeWorkspace: sanitizeRuntimeWorkspace(activeWorkspace),
    activeTaskProjectKey: findRuntimeTaskProjectKey(state.runtimeWork, state.currentRuntimeTask),
    runtimeWorkSummary: summarizeRuntimeWork(state.runtimeWork, lifecycle),
    lifecycleUnreadTaskCount: lifecycle.unreadTaskKeys.size,
    visibleUnreadTaskCount: taskReminders.unreadCount,
    devices: state.devices.map(device => ({
      id: device.id,
      device_id: device.device_id,
      name: device.name,
      status: device.status,
      is_default: device.is_default,
      device_type: device.device_type,
      capabilities: device.capabilities,
      slot_used: device.slot_used,
      slot_max: device.slot_max,
      executor_version: device.executor_version,
      runtime_instance_id: device.runtime_instance_id,
      runtime_routes: device.runtime_routes,
    })),
    standaloneDeviceId: state.standaloneDeviceId,
    standaloneWorkspacePath: state.standaloneWorkspacePath,
    selectedDeviceWorkspaceId: state.selectedDeviceWorkspaceId,
    composer,
    cloudWorkStatus,
  }
}

export function updateWorkbenchDebugSnapshot(input: WorkbenchDebugSnapshotInput) {
  workbenchSnapshotProvider = null
  workbenchSnapshot = buildWorkbenchDebugSnapshot(input)
}

export function registerWorkbenchDebugSnapshotProvider(
  provider: () => WorkbenchDebugSnapshotInput | null
) {
  workbenchSnapshotProvider = provider
}

export function unregisterWorkbenchDebugSnapshotProvider(
  provider: () => WorkbenchDebugSnapshotInput | null
) {
  if (workbenchSnapshotProvider === provider) {
    const input = provider()
    if (input) workbenchSnapshot = buildWorkbenchDebugSnapshot(input)
    workbenchSnapshotProvider = null
  }
}

function buildRuntimePaneDebugSnapshot(
  snapshot: RuntimePaneDebugSnapshotInput
): RuntimePaneDebugSnapshot {
  return {
    ...snapshot,
    status: {
      ...snapshot.status,
      activeAssistantMessage: snapshot.status.activeAssistantMessage
        ? createMessageSummaryItem(snapshot.status.activeAssistantMessage)
        : null,
    },
    currentRuntimeTask: sanitizeRuntimeTaskAddress(snapshot.currentRuntimeTask),
    updatedAt: new Date().toISOString(),
  }
}

export function updateRuntimePaneDebugSnapshot(
  snapshot: RuntimePaneDebugSnapshotInput,
  options?: { enabled?: boolean }
) {
  if (options?.enabled === false) return

  paneSnapshotProvider = null
  paneSnapshot = buildRuntimePaneDebugSnapshot(snapshot)
  recordRuntimePaneTransition(paneSnapshot)
}

export function registerRuntimePaneDebugSnapshotProvider(
  provider: () => RuntimePaneDebugSnapshotInput | null
) {
  paneSnapshotProvider = provider
}

export function unregisterRuntimePaneDebugSnapshotProvider(
  provider: () => RuntimePaneDebugSnapshotInput | null
) {
  if (paneSnapshotProvider === provider) {
    const input = provider()
    if (input) paneSnapshot = buildRuntimePaneDebugSnapshot(input)
    paneSnapshotProvider = null
  }
}

export function recordRuntimePaneLifecycleTransition(
  currentRuntimeTask: RuntimeTaskAddress | null,
  status: RuntimePaneStatus,
  messages: WorkbenchMessage[]
) {
  recordRuntimePaneTransition({
    updatedAt: new Date().toISOString(),
    currentRuntimeTask: sanitizeRuntimeTaskAddress(currentRuntimeTask),
    status: {
      ...status,
      activeAssistantMessage: status.activeAssistantMessage
        ? createMessageSummaryItem(status.activeAssistantMessage)
        : null,
    },
    messageSummary: summarizeMessages(messages),
  } as RuntimePaneDebugSnapshot)
}

export function clearWorkbenchDebugLogs() {
  debugLogs.length = 0
  nextDebugLogIndex = 0
  clearRuntimePaneTransitions()
}

export function getWorkbenchDebugSnapshot(): WorkbenchDebugSnapshot {
  const workbenchInput = workbenchSnapshotProvider?.() ?? null
  const workbench = workbenchInput ? buildWorkbenchDebugSnapshot(workbenchInput) : workbenchSnapshot
  const paneInput = paneSnapshotProvider?.() ?? null
  const pane = paneInput ? buildRuntimePaneDebugSnapshot(paneInput) : paneSnapshot
  return {
    idleTasks: getIdleTaskSchedulerDiagnostics(),
    updatedAt: new Date().toISOString(),
    workbench,
    pane,
    logs:
      debugLogs.length < DEBUG_LOG_LIMIT || nextDebugLogIndex === 0
        ? debugLogs.slice()
        : debugLogs.slice(nextDebugLogIndex).concat(debugLogs.slice(0, nextDebugLogIndex)),
    logLimit: DEBUG_LOG_LIMIT,
    paneTransitions: getRuntimePaneTransitions(),
  }
}

export function summarizeMessages(messages: WorkbenchMessage[]): MessageSummary {
  const byRole: Record<string, number> = {}
  const byStatus: Record<string, number> = {}
  let activeAssistant: WorkbenchMessage | undefined
  for (const message of messages) {
    const role = message.role || 'unknown'
    const status = message.status || 'unknown'
    byRole[role] = (byRole[role] ?? 0) + 1
    byStatus[status] = (byStatus[status] ?? 0) + 1
    if (role === 'assistant' && status === 'streaming') activeAssistant = message
  }
  const last = messages.at(-1)
  const lastMessage = last ? createMessageSummaryItem(last) : null
  const activeAssistantMessage =
    activeAssistant && activeAssistant !== last
      ? createMessageSummaryItem(activeAssistant)
      : activeAssistant
        ? lastMessage
        : null
  return { total: messages.length, byRole, byStatus, activeAssistantMessage, lastMessage }
}

export function summarizeRuntimePaneMemory({
  messages,
  currentRuntimeTask,
  loadedRanges,
}: {
  messages: WorkbenchMessage[]
  currentRuntimeTask: RuntimeTaskAddress | null
  loadedRanges: RuntimePaneLoadedRange[]
}): RuntimePaneMemoryDiagnostics {
  if (!isRuntimePaneMemoryDiagnosticsEnabled()) {
    return emptyRuntimePaneMemoryDiagnostics()
  }

  let contentChars = 0
  let blockCount = 0
  let toolBlockCount = 0
  let toolOutputApproxChars = 0
  let renderPayloadApproxChars = 0
  let attachmentCount = 0
  let attachmentPathChars = 0
  let referenceCount = 0
  let memoryCitationCount = 0
  const topToolOutputs: RuntimePaneToolOutputDiagnostic[] = []

  for (const message of messages) {
    contentChars += message.content.length
    attachmentCount += message.attachments?.length ?? 0
    attachmentPathChars +=
      message.attachments?.reduce(
        (total, attachment) =>
          total +
          String(attachment.filename ?? '').length +
          String(attachment.local_path ?? '').length +
          String(attachment.local_preview_url ?? '').length,
        0
      ) ?? 0
    referenceCount += message.references?.length ?? 0
    memoryCitationCount += message.memoryCitations?.length ?? 0

    for (const block of message.blocks ?? []) {
      blockCount += 1
      if (block.type !== 'tool') continue

      toolBlockCount += 1
      const outputEstimate = estimateApproxChars(block.toolOutput)
      const renderPayloadEstimate = estimateApproxChars(block.renderPayload)
      toolOutputApproxChars += outputEstimate.chars
      renderPayloadApproxChars += renderPayloadEstimate.chars
      topToolOutputs.push({
        messageId: message.id,
        blockId: block.id,
        toolName: block.toolName,
        status: block.status,
        approxChars: outputEstimate.chars,
        outputType: valueType(block.toolOutput),
      })
    }
  }

  const runtimeHandleEstimate = estimateApproxChars(currentRuntimeTask?.runtimeHandle)
  const normalizedRanges = loadedRanges
    .filter(range => Number.isFinite(range.start) && Number.isFinite(range.end))
    .map(range => ({ start: range.start, end: range.end }))

  return {
    messages: {
      count: messages.length,
      contentChars,
      blockCount,
      toolBlockCount,
      toolOutputApproxChars,
      renderPayloadApproxChars,
      attachmentCount,
      attachmentPathChars,
      referenceCount,
      memoryCitationCount,
      topToolOutputs: topToolOutputs
        .sort((left, right) => right.approxChars - left.approxChars)
        .slice(0, TOP_TOOL_OUTPUT_LIMIT),
    },
    currentRuntimeTask: currentRuntimeTask
      ? {
          hasRuntimeHandle: Boolean(currentRuntimeTask.runtimeHandle),
          runtimeHandleKeys: currentRuntimeTask.runtimeHandle
            ? Object.keys(currentRuntimeTask.runtimeHandle).sort()
            : [],
          runtimeHandleApproxChars: runtimeHandleEstimate.chars,
          runtimeHandleEstimateTruncated: runtimeHandleEstimate.truncated,
        }
      : null,
    transcript: {
      loadedRangeCount: normalizedRanges.length,
      loadedRanges: normalizedRanges,
      loadedMessageSlots: normalizedRanges.reduce(
        (total, range) => total + Math.max(0, range.end - range.start),
        0
      ),
    },
    dom: summarizeRuntimePaneDom(),
  }
}

function isRuntimePaneMemoryDiagnosticsEnabled(): boolean {
  if (typeof document !== 'undefined' && document.getElementById(DEBUG_PANEL_ID)) {
    return true
  }
  return globalThis.localStorage?.getItem(RUNTIME_MEMORY_DIAGNOSTICS_STORAGE_KEY) === '1'
}

function emptyRuntimePaneMemoryDiagnostics(): RuntimePaneMemoryDiagnostics {
  return {
    messages: {
      count: 0,
      contentChars: 0,
      blockCount: 0,
      toolBlockCount: 0,
      toolOutputApproxChars: 0,
      renderPayloadApproxChars: 0,
      attachmentCount: 0,
      attachmentPathChars: 0,
      referenceCount: 0,
      memoryCitationCount: 0,
      topToolOutputs: [],
    },
    currentRuntimeTask: null,
    transcript: {
      loadedRangeCount: 0,
      loadedRanges: [],
      loadedMessageSlots: 0,
    },
    dom: {
      messageNodes: 0,
      processingBlockNodes: 0,
      codeBlocks: 0,
    },
  }
}

function runtimeTaskThreadId(
  task: Pick<RuntimeTaskAddress, 'threadId' | 'runtimeHandle'>
): string | null {
  const threadId = [
    task.threadId,
    task.runtimeHandle?.threadId,
    task.runtimeHandle?.thread_id,
  ].find(value => typeof value === 'string' && value.trim())
  return typeof threadId === 'string' ? threadId.trim() : null
}

function sanitizeRuntimeTaskAddress(
  address: RuntimeTaskAddress | null
): RuntimeTaskAddressDebug | null {
  if (!address) return null
  const runtimeHandleEstimate = estimateApproxChars(address.runtimeHandle)
  return {
    deviceId: address.deviceId,
    taskId: address.taskId,
    threadId: runtimeTaskThreadId(address),
    workspacePath: address.workspacePath ?? null,
    hasRuntimeHandle: Boolean(address.runtimeHandle),
    runtimeHandleKeys: address.runtimeHandle ? Object.keys(address.runtimeHandle).sort() : [],
    runtimeHandleApproxChars: runtimeHandleEstimate.chars,
    runtimeHandleEstimateTruncated: runtimeHandleEstimate.truncated,
  }
}

function sanitizeRuntimeTaskSummary(
  task: RuntimeDeviceWorkspace['tasks'][number] | null
): RuntimeTaskSummaryDebug | null {
  if (!task) return null
  const runtimeHandleEstimate = estimateApproxChars(task.runtimeHandle)
  return {
    taskId: task.taskId,
    threadId: runtimeTaskThreadId(task),
    workspacePath: task.workspacePath,
    workspaceKind: task.workspaceKind ?? null,
    worktreeId: task.worktreeId ?? null,
    title: task.title,
    runtime: task.runtime,
    createdAt: task.createdAt ?? null,
    updatedAt: task.updatedAt ?? null,
    status: task.status ?? null,
    modelSelection: task.modelSelection,
    hasRuntimeHandle: Boolean(task.runtimeHandle),
    runtimeHandleKeys: task.runtimeHandle ? Object.keys(task.runtimeHandle).sort() : [],
    runtimeHandleApproxChars: runtimeHandleEstimate.chars,
    runtimeHandleEstimateTruncated: runtimeHandleEstimate.truncated,
  }
}

function sanitizeRuntimeWorkspace(
  workspace: RuntimeDeviceWorkspace | null
): RuntimeDeviceWorkspaceDebug | null {
  if (!workspace) return null
  // Lifecycle publications reuse the work list until the next list response.
  // Its workspace contains only list metadata, which is independent of live turns.
  const cached = sanitizedRuntimeWorkspaces.get(workspace)
  if (cached) return cached
  const sanitized = {
    deviceId: workspace.deviceId,
    deviceName: workspace.deviceName ?? null,
    workspacePath: workspace.workspacePath,
    workspaceKind: workspace.workspaceKind ?? null,
    worktreeId: workspace.worktreeId ?? null,
    label: workspace.label ?? null,
    tasks: workspace.tasks
      .map(task => sanitizeRuntimeTaskSummary(task))
      .filter((task): task is RuntimeTaskSummaryDebug => task !== null),
  }
  sanitizedRuntimeWorkspaces.set(workspace, sanitized)
  return sanitized
}

function createMessageSummaryItem(message: WorkbenchMessage): MessageSummaryItem {
  const generatedImages = (message.blocks ?? []).flatMap(block => {
    if (block.type !== 'tool' || block.toolName !== 'image_generation') return []
    const payload =
      block.renderPayload &&
      typeof block.renderPayload === 'object' &&
      !Array.isArray(block.renderPayload)
        ? (block.renderPayload as Record<string, unknown>)
        : null
    const source = payload?.source
    const workspaceSource =
      source && typeof source === 'object' && !Array.isArray(source)
        ? (source as Record<string, unknown>)
        : null
    return [
      {
        id: block.id,
        status: block.status,
        hasPayload: payload?.kind === 'image_generation',
        hasWorkspaceSource:
          workspaceSource?.type === 'workspace_file' &&
          ['deviceId', 'workspacePath', 'path'].every(
            key =>
              typeof workspaceSource[key] === 'string' && workspaceSource[key].trim().length > 0
          ),
        hasInlineData: typeof payload?.imageBase64 === 'string' && payload.imageBase64.length > 0,
        hasMimeType: typeof payload?.mimeType === 'string' && payload.mimeType.length > 0,
      },
    ]
  })
  return {
    id: message.id,
    role: message.role,
    status: message.status,
    runtimeStatus: message.runtimeStatus ?? null,
    runtimeMessageIndex:
      typeof message.runtimeMessageIndex === 'number' ? message.runtimeMessageIndex : null,
    contentLength: message.content.length,
    displayItems: summarizeRuntimeDisplayItems(message),
    blockCount: message.blocks?.length ?? 0,
    hasFileChanges: Boolean(message.fileChanges),
    referenceCount: message.references?.length ?? 0,
    memoryCitationCount: message.memoryCitations?.length ?? 0,
    ...(generatedImages.length ? { generatedImages } : {}),
  }
}

export function compareMessageStyles(messages: WorkbenchMessage[]): MessageStyleComparison {
  const transcriptMessage =
    messages.findLast(
      message =>
        message.role === 'assistant' &&
        message.status !== 'streaming' &&
        typeof message.runtimeMessageIndex === 'number'
    ) ??
    messages.findLast(message => message.role === 'assistant' && message.status !== 'streaming') ??
    null
  const streamingMessage =
    messages.findLast(message => message.role === 'assistant' && message.status === 'streaming') ??
    null
  const transcriptLoaded = transcriptMessage
    ? createMessageStyleSample('Transcript loaded assistant message', transcriptMessage)
    : null
  const currentStreaming = streamingMessage
    ? createMessageStyleSample('Current streaming assistant message', streamingMessage)
    : null

  return {
    transcriptLoaded,
    currentStreaming,
    fieldDiff: buildMessageStyleFieldDiff(transcriptLoaded, currentStreaming),
    renderingRules: [
      'Both paths render through MessageList -> AssistantMessage with the same base assistant container classes.',
      'Streaming messages set status=streaming, hide hover actions, pass isStreaming=true to ToolBlocksDisplay, suppress final artifacts, and may show AssistantThinkingIndicator.',
      'Loaded transcript messages usually have status=done, runtimeMessageIndex, completedAt/runtimeStatus from the transcript API, can show hover actions, final references, memory citations, web search sources, and file changes.',
      'A transcript message can still render as streaming if the transcript API returns a runtime status such as running, active, busy, pending, or streaming.',
    ],
  }
}

function recordDebugLog(args: unknown[]) {
  let entryLength = 0
  const serializedArgs = args.map(arg => {
    const serialized = truncateDebugLogValue(serializeLogArgument(arg), DEBUG_LOG_ARGUMENT_LIMIT)
    entryLength += serialized.length
    return serialized
  })

  debugLogs[nextDebugLogIndex] = {
    id: ++debugLogSequence,
    timestamp: new Date().toISOString(),
    args:
      entryLength <= DEBUG_LOG_ENTRY_LIMIT
        ? serializedArgs
        : trimDebugLogEntry(serializedArgs, DEBUG_LOG_ENTRY_LIMIT),
  }
  nextDebugLogIndex = (nextDebugLogIndex + 1) % DEBUG_LOG_LIMIT
}

function createMessageStyleSample(label: string, message: WorkbenchMessage): MessageStyleSample {
  const blocks = message.blocks ?? []
  const runningBlockCount = blocks.filter(
    block => block.status !== 'done' && block.status !== 'error'
  ).length
  const hasVisibleContent = Boolean(message.content.trim())
  const isStreaming = message.status === 'streaming'
  const hasRunningBlocks = runningBlockCount > 0
  const isAssistantRunning = isStreaming || hasRunningBlocks

  return {
    label,
    id: message.id,
    role: message.role,
    status: message.status,
    runtimeStatus: message.runtimeStatus ?? null,
    runtimeMessageIndex:
      typeof message.runtimeMessageIndex === 'number' ? message.runtimeMessageIndex : null,
    subtaskId: typeof message.subtaskId === 'string' ? message.subtaskId : null,
    createdAt: message.createdAt,
    completedAt: message.completedAt ?? null,
    contentPreview: truncatePreview(message.content.trim() || '[empty]'),
    hasVisibleContent,
    blockCount: blocks.length,
    runningBlockCount,
    hasFileChanges: Boolean(message.fileChanges),
    referenceCount: message.references?.length ?? 0,
    memoryCitationCount: message.memoryCitations?.length ?? 0,
    expectedUi: buildExpectedMessageUi({
      isStreaming,
      isAssistantRunning,
      hasRunningBlocks,
      hasVisibleContent,
      hasBlocks: blocks.length > 0,
      hasFileChanges: Boolean(message.fileChanges),
      referenceCount: message.references?.length ?? 0,
      memoryCitationCount: message.memoryCitations?.length ?? 0,
    }),
  }
}

function buildExpectedMessageUi({
  isStreaming,
  isAssistantRunning,
  hasRunningBlocks,
  hasVisibleContent,
  hasBlocks,
  hasFileChanges,
  referenceCount,
  memoryCitationCount,
}: {
  isStreaming: boolean
  isAssistantRunning: boolean
  hasRunningBlocks: boolean
  hasVisibleContent: boolean
  hasBlocks: boolean
  hasFileChanges: boolean
  referenceCount: number
  memoryCitationCount: number
}): string[] {
  const entries = ['base assistant: min-w-0 overflow-x-hidden text-sm leading-6 text-text-primary']
  if (hasBlocks || isAssistantRunning) {
    entries.push(`ToolBlocksDisplay isStreaming=${isStreaming}`)
  }
  if (isAssistantRunning && (!hasVisibleContent || hasRunningBlocks)) {
    entries.push('AssistantThinkingIndicator visible')
  }
  if (hasVisibleContent) {
    entries.push('AssistantMarkdown visible')
  }
  if (!isAssistantRunning && referenceCount > 0) {
    entries.push('CodexReferenceList visible')
  }
  if (!isAssistantRunning && memoryCitationCount > 0) {
    entries.push('CodexMemoryCitations visible')
  }
  if (!isAssistantRunning && hasFileChanges) {
    entries.push('FileChangesCard visible')
  }
  entries.push(
    isStreaming
      ? 'MessageHoverActions hidden while streaming'
      : 'MessageHoverActions available on hover'
  )
  return entries
}

function buildMessageStyleFieldDiff(
  transcriptLoaded: MessageStyleSample | null,
  currentStreaming: MessageStyleSample | null
): MessageStyleFieldDiff[] {
  const fields: (keyof MessageStyleSample)[] = [
    'status',
    'runtimeStatus',
    'runtimeMessageIndex',
    'completedAt',
    'blockCount',
    'runningBlockCount',
    'hasFileChanges',
    'referenceCount',
    'memoryCitationCount',
    'hasVisibleContent',
  ]

  return fields.map(field => ({
    field,
    transcriptLoaded: transcriptLoaded?.[field] ?? null,
    currentStreaming: currentStreaming?.[field] ?? null,
  }))
}

function truncatePreview(value: string): string {
  return value.length <= 600 ? value : `${value.slice(0, 600)}...`
}

function estimateApproxChars(value: unknown): { chars: number; truncated: boolean } {
  const seen = new WeakSet<object>()
  let visited = 0
  let truncated = false

  const visit = (item: unknown): number => {
    if (visited >= MEMORY_ESTIMATE_NODE_LIMIT) {
      truncated = true
      return 0
    }
    visited += 1

    if (typeof item === 'string') return item.length
    if (typeof item === 'number' || typeof item === 'boolean' || typeof item === 'bigint') {
      return String(item).length
    }
    if (
      item === null ||
      item === undefined ||
      typeof item === 'symbol' ||
      typeof item === 'function'
    ) {
      return 0
    }
    if (Array.isArray(item)) {
      if (seen.has(item)) return 0
      seen.add(item)
      return item.reduce((total, value) => total + visit(value), 0)
    }
    if (typeof item === 'object') {
      if (seen.has(item)) return 0
      seen.add(item)
      let total = 0
      for (const [key, nestedValue] of Object.entries(item as Record<string, unknown>)) {
        total += key.length + visit(nestedValue)
        if (visited >= MEMORY_ESTIMATE_NODE_LIMIT) {
          truncated = true
          break
        }
      }
      return total
    }
    return 0
  }

  return { chars: visit(value), truncated }
}

function valueType(value: unknown): string {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

function summarizeRuntimePaneDom(): RuntimePaneMemoryDiagnostics['dom'] {
  if (typeof document === 'undefined') {
    return { messageNodes: 0, processingBlockNodes: 0, codeBlocks: 0 }
  }

  return {
    messageNodes: document.querySelectorAll('[data-message-id]').length,
    processingBlockNodes: document.querySelectorAll('[data-processing-block-id]').length,
    codeBlocks: document.querySelectorAll('pre code, pre').length,
  }
}

function serializeLogArgument(value: unknown): string {
  if (value instanceof Error) {
    return value.stack || `${value.name}: ${value.message}`
  }

  if (typeof value === 'string') return value

  try {
    const serialized = JSON.stringify(value)
    if (serialized !== undefined) return serialized
  } catch {
    return String(value)
  }

  return String(value)
}

function truncateDebugLogValue(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const suffix = `... [truncated ${value.length - maxLength} chars]`
  if (maxLength <= suffix.length) return value.slice(0, maxLength)
  return `${value.slice(0, maxLength - suffix.length)}${suffix}`
}

function trimDebugLogEntry(args: string[], maxLength: number): string[] {
  const trimmed: string[] = []
  let remaining = maxLength

  for (const arg of args) {
    if (remaining <= 0) break
    const next = truncateDebugLogValue(arg, remaining)
    trimmed.push(next)
    remaining -= next.length
  }

  const omittedCount = args.length - trimmed.length
  if (omittedCount > 0) {
    trimmed.push(`[omitted ${omittedCount} debug args]`)
  }

  return trimmed
}

function summarizeRuntimeWork(
  runtimeWork: RuntimeWorkListResponse | null,
  lifecycle: RuntimeTaskLifecycleStoreSnapshot
): RuntimeWorkSummary {
  if (!runtimeWork) {
    return {
      totalTasks: 0,
      projectCount: 0,
      projectWorkspaceCount: 0,
      chatWorkspaceCount: 0,
      runningTaskCount: 0,
    }
  }

  const projectWorkspaces = runtimeWork.projects.flatMap(project => project.deviceWorkspaces)
  return {
    totalTasks: runtimeWork.totalTasks,
    projectCount: runtimeWork.projects.length,
    projectWorkspaceCount: projectWorkspaces.length,
    chatWorkspaceCount: runtimeWork.chats.length,
    runningTaskCount: lifecycle.runningTaskKeys.size,
  }
}

function findRuntimeTaskProjectKey(
  runtimeWork: RuntimeWorkListResponse | null,
  address: RuntimeTaskAddress | null
): string | null {
  if (!runtimeWork || !address) return null
  for (const project of runtimeWork.projects) {
    const containsTask = project.deviceWorkspaces.some(
      workspace =>
        workspace.deviceId === address.deviceId &&
        workspace.tasks.some(task => task.taskId === address.taskId)
    )
    if (containsTask) return project.project.key
  }
  const isStandaloneChat = runtimeWork.chats.some(
    workspace =>
      workspace.deviceId === address.deviceId &&
      workspace.tasks.some(task => task.taskId === address.taskId)
  )
  return isStandaloneChat ? 'chats' : null
}

function findRuntimeWorkspace(
  runtimeWork: RuntimeWorkListResponse | null,
  address: RuntimeTaskAddress | null
): RuntimeDeviceWorkspace | null {
  if (!runtimeWork || !address) return null
  const workspaces = [
    ...runtimeWork.chats,
    ...runtimeWork.projects.flatMap(project => project.deviceWorkspaces),
  ]

  return (
    workspaces.find(
      workspace =>
        workspace.deviceId === address.deviceId &&
        workspace.tasks.some(task => task.taskId === address.taskId)
    ) ?? null
  )
}
