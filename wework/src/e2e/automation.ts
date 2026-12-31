import { collectIssueDrawerDiagnostics } from './issue-drawer-diagnostics'
import { waitForDomChange } from './waitForDomChange'
import { readNativeModelFixtures, writeNativeModelFixtures } from './native-model-fixtures'
import { collectConversationRenderingDiagnostics } from './conversation-rendering-diagnostics'
import {
  getProviderConfigurationState,
  reloadProviderConfiguration,
} from '@/features/model-settings/providerModelConfiguration'
import { getMainWindowFocusDiagnostics } from '@/desktop/windowFocus'
import { completeDesktopControlCommand, type DesktopControlResult } from './desktop-control-command'
import { captureHarnessAppLaunchDiagnostics } from './harness-app-launch-diagnostics'
import { createDesktopControlFile } from './file-fixture'
import { selectDesktopControlFile } from './select-file'
import { getRuntimeConfig, joinAppPath, stripAppBasePath } from '@/config/runtime'
import { createElementFrameSampler } from './element-frame-metrics'
import { readElementVisibility, readSelectionVisibility } from './element-visibility'
import { startScrollStabilitySampler, type ScrollStabilitySample } from './scroll-stability-sampler'
import { removeToken, setToken } from '@/api/auth'
import { createHttpClient } from '@/api/http'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { resolveRuntimeProviderExtension, type LocalPluginImportPreview } from '@/providers'
import {
  testLocalModelConnection,
  type TestLocalModelConnectionInput,
  type TestLocalModelConnectionResult,
} from '@/features/model-settings/localModelConnectionTest'
import {
  getDesktopWindowLabel,
  isDesktopRuntime,
  isElectronRuntime,
} from '@/lib/runtime-environment'
import {
  normalizeCloudBackendUrl,
  normalizeStoredCloudConnection,
  saveStoredCloudConnection,
} from '@/features/cloud-connection/cloudConnectionStorage'
import {
  listLegacyLocalModelConfigs,
  LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
  saveLocalModelConfig,
} from '@/features/model-settings/localModelSettings'
import { getProviderModelConfigs } from '@/features/model-settings/providerModelState'
import { saveLocalProxyUrl } from '@/features/model-settings/localProxySettings'
import { saveLocalUserPreferences } from '@/api/local/localSession'
import { desktopControlExtension } from '@extensions/desktop-control'
import { composeDesktopInput } from './input-composition'
import { recordComposerSubmitModel } from './composer-submit-model-diagnostics'
import type { DesktopControlCommand } from '@/extensions/desktop-control-contract'
import { parseDesktopControlKey } from './desktop-control-keyboard'
import { decodeDesktopControlImage } from './desktop-control-image'
import {
  getNativeTerminalDiagnostics,
  recordNativeTerminalKey,
} from './native-terminal-diagnostics'
import { sendNativeKeyAndWait } from './native-key-acknowledgement'
import { fillNativeEditor } from './native-editor-fill'
import {
  createNativeKeyObservation,
  readNativeTerminalViewport,
  waitForNativeTerminalPageUp,
} from './native-key-observation'
import { getWorkbenchDebugSnapshot } from '@/lib/debugPanel'
import {
  getRuntimeStreamDiagnostics,
  startRuntimeStreamDiagnostics,
  stopRuntimeStreamDiagnostics,
} from '@/stream/runtimeStreamDiagnostics'
import { hasInFlightPluginDeviceSync } from '@/features/plugins/pluginDeviceAutoSync'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import {
  getDesktopControlDiagnostics,
  recordDesktopControlPhase,
} from './desktop-control-diagnostics'
import {
  getConversationDiagnosticsSnapshot,
  setComponentRenderDiagnosticPhase,
  setConversationFrameProbeEnabled,
  startComponentRenderDiagnosticCapture,
  startConversationDiagnosticCapture,
  stopComponentRenderDiagnosticCapture,
} from '@wegent/collaboration/conversation/conversationDiagnostics'
import { getComposerDiagnosticsSnapshot } from '@/components/chat/composer/composerDiagnostics'
import { readConversationSearchContent } from '@wegent/collaboration/conversation'
import { matchConversationText } from '@wegent/chat-core/conversation-search'
import { getComposerApps } from '@/components/chat/composer/composerAppsSnapshot'
import {
  getRuntimeConversationCacheStats,
  getRuntimeConversationMessagesForLogicalAddress,
  reconcileRuntimeConversationSnapshot,
} from '@/features/workbench/runtimeConversationCache'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimeTaskLifecycleSnapshot } from '@/features/workbench/runtimeTaskLifecycle/types'
import { summarizeRuntimeTaskExecution } from '@/features/workbench/runtimeTaskLifecycle/projection'
import {
  awaitLocalExecutorRequestHoldForE2E,
  failNextLocalExecutorRequestForE2E,
  ensureBundledPluginInstalled,
  getInitializedBundledPluginMarketplace,
  getBundledPluginUpdateState,
  getLocalExecutorRequestHoldSnapshotForE2E,
  getLocalExecutorStatus,
  holdLocalExecutorRequestsForE2E,
  readLocalExecutorLog,
  releaseLocalExecutorRequestHoldForE2E,
} from '@/desktop/localExecutor'
import {
  dispatchDesktopRuntimeControl,
  executeVerificationControlCommand,
} from './verification-control'
import { captureEmbeddedBrowserSnapshot, evalEmbeddedBrowserJson } from '@/lib/embedded-browser'
import {
  desktopControlElementEnabled as desktopControlChoiceEnabled,
  desktopControlSelectionValue,
  chooseDesktopControlChoice,
  selectDesktopControlChoice,
  selectDesktopControlOption,
} from './desktop-control-select'
import { cloudIdentityFailure } from './cloud-identity-diagnostics'
import { dispatchDesktopControlWheel } from './desktop-control-wheel'
import {
  getAppPreferences,
  updateAppPreferences,
  type AppPreferencesPatch,
} from '@/desktop/appPreferences'
import type { LocalHarnessId } from '@/lib/local-harness'
import {
  getDesktopE2ERuntimeConfig,
  loadDesktopE2ERuntimeConfig,
  setDesktopE2ECloudSessionToken,
  DESKTOP_E2E_CLOUD_SESSION_CHANGED_EVENT,
  type DesktopE2ERuntimeConfig,
} from './runtime-config'
import { installDesktopE2EClipboard } from './clipboard'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { waitForDesktopHostEventDelivery } from './desktop-host-event-delivery'
import { bindDshConversationController } from '@/features/dsh-runtime/dshExtensions'
import { readConversationAssetChunk } from '@/features/dsh-runtime/dshConversationTranscript'
import { RUNTIME_WORK_CHANGED_EVENT } from '@/desktop/runtimeWorkSync'
import {
  armRuntimeTransportGate,
  readRuntimeTransportGate,
  releaseRuntimeTransportGate,
  resetRuntimeTransportGates,
} from './runtime-transport-gates'
import type {
  WeworkConversationAssetChunk,
  WeworkConversationSnapshot,
} from '../../dsh/app-wework/client'
import { suspendDshTerminalEventDelivery } from '@/api/dsh/terminalTransport'
import {
  collectLocalHarnessDiagnostics,
  installLocalHarnessDiagnostics,
} from './local-harness-diagnostics'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { notifyConnectorAuthorizationChanged } from '@/api/cloud/connectorApps'
import { nextConnectorSyncRevision } from '@/features/cloud-connection/connectorSyncRevision'
import { flushDesktopLocalStoragePersistence } from '@/desktop/localStoragePersistence'
import type { LocalPluginInventoryRead } from '@/features/plugins/pluginInventorySources'
import { checkForWeworkUpdate, downloadPendingWeworkUpdate } from '@/lib/app-updater'
import { saveTelemetryConsent } from '@/telemetry/sessionConsent'
import { weworkTaskScheme } from '@/features/notifications/scheme'
import {
  E2E_DROPPED_RUNTIME_EVENTS_KEY,
  E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY,
  E2E_RUNTIME_EVENT_DISPATCHERS_KEY,
  E2E_RUNTIME_EVENT_LISTENERS_KEY,
} from '@/api/runtime/runtimeChatStream'

const backgroundRequestProbe = new Map<number, string>()
let backgroundRequestProbePending: Promise<unknown>[] = []

interface IsolatedSurfaceProbeWebview extends HTMLElement {
  executeJavaScript(code: string): Promise<unknown>
}
let isolatedSurfaceProbeWebview: IsolatedSurfaceProbeWebview | null = null

const DEFAULT_WAIT_TIMEOUT_MS = 5000
const LOCAL_MODEL_SEND_CIRCUIT_BREAKER_ERROR = 'WEWORK_E2E_LOCAL_MODEL_SEND_CIRCUIT_OPEN'

type E2ERuntimeEvent = { event: string; payload: Record<string, unknown> }

const runtimeCleanupEvents = new Map<string, Record<string, unknown>>()
const runtimeCleanupTaskIds = new Set<string>()
const runtimeCleanupWaiters = new Set<{
  taskIds: string[]
  resolve: (value: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof globalThis.setTimeout>
}>()
let runtimeCleanupListenerSet: Set<(event: E2ERuntimeEvent) => void> | null = null
let runtimeCleanupRecorder: ((event: E2ERuntimeEvent) => void) | null = null

function runtimeCleanupPayload(taskIds: string[]) {
  return {
    cleanupByTaskId: Object.fromEntries(
      taskIds
        .filter(taskId => runtimeCleanupEvents.has(taskId))
        .map(taskId => [taskId, runtimeCleanupEvents.get(taskId)])
    ),
  }
}

function resolveRuntimeCleanupWaiters() {
  for (const waiter of [...runtimeCleanupWaiters]) {
    if (!waiter.taskIds.every(taskId => runtimeCleanupEvents.has(taskId))) continue
    globalThis.clearTimeout(waiter.timer)
    runtimeCleanupWaiters.delete(waiter)
    waiter.resolve(JSON.stringify(runtimeCleanupPayload(waiter.taskIds)))
  }
}

function ensureRuntimeCleanupRecorder(): void {
  const root = globalThis as typeof globalThis & {
    [E2E_RUNTIME_EVENT_LISTENERS_KEY]?: Set<(event: E2ERuntimeEvent) => void>
  }
  const listeners = (root[E2E_RUNTIME_EVENT_LISTENERS_KEY] ??= new Set())
  if (!runtimeCleanupRecorder) {
    runtimeCleanupRecorder = (event: E2ERuntimeEvent) => {
      if (event.event !== 'runtime.work.changed') return
      const taskId = typeof event.payload.taskId === 'string' ? event.payload.taskId.trim() : ''
      if (!runtimeCleanupTaskIds.has(taskId)) return
      const data = event.payload.data
      if (!data || typeof data !== 'object' || Array.isArray(data)) return
      const cleanup = (data as Record<string, unknown>).archiveCleanup
      if (!cleanup || typeof cleanup !== 'object' || Array.isArray(cleanup)) return
      runtimeCleanupEvents.set(taskId, cleanup as Record<string, unknown>)
      resolveRuntimeCleanupWaiters()
    }
  }
  if (runtimeCleanupListenerSet !== listeners) {
    runtimeCleanupListenerSet?.delete(runtimeCleanupRecorder)
    listeners.add(runtimeCleanupRecorder)
    runtimeCleanupListenerSet = listeners
  }
}

function runtimeCleanupTaskIdList(command: DesktopControlCommand): string[] {
  const request = JSON.parse(command.value ?? '{}') as {
    taskIds?: unknown
  }
  const taskIds = Array.isArray(request.taskIds)
    ? [
        ...new Set(
          request.taskIds.filter(
            (taskId): taskId is string => typeof taskId === 'string' && taskId.trim() !== ''
          )
        ),
      ]
    : []
  if (taskIds.length === 0) {
    throw new Error('Runtime cleanup event tracking requires at least one taskId')
  }
  return taskIds
}

function startRuntimeCleanupRecorder(command: DesktopControlCommand): string {
  const taskIds = runtimeCleanupTaskIdList(command)
  for (const taskId of taskIds) {
    runtimeCleanupTaskIds.add(taskId)
    runtimeCleanupEvents.delete(taskId)
  }
  ensureRuntimeCleanupRecorder()
  return JSON.stringify({ started: true, taskIds })
}

function waitForRuntimeCleanupEvents(command: DesktopControlCommand): Promise<string> {
  const taskIds = runtimeCleanupTaskIdList(command)
  const request = JSON.parse(command.value ?? '{}') as {
    timeoutMs?: unknown
  }
  const timeoutMs = Number(request.timeoutMs ?? command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('waitForRuntimeCleanupEvents requires a positive timeout')
  }
  for (const taskId of taskIds) runtimeCleanupTaskIds.add(taskId)
  ensureRuntimeCleanupRecorder()
  if (taskIds.every(taskId => runtimeCleanupEvents.has(taskId))) {
    return Promise.resolve(JSON.stringify(runtimeCleanupPayload(taskIds)))
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      taskIds,
      resolve,
      reject,
      timer: globalThis.setTimeout(() => {
        runtimeCleanupWaiters.delete(waiter)
        const missing = taskIds.filter(taskId => !runtimeCleanupEvents.has(taskId))
        reject(
          new Error(
            `Runtime cleanup did not finish for ${missing.join(', ')}; received=${JSON.stringify(
              runtimeCleanupPayload(taskIds)
            )}`
          )
        )
      }, timeoutMs),
    }
    runtimeCleanupWaiters.add(waiter)
    resolveRuntimeCleanupWaiters()
  })
}

function pluginSourceReadDiagnostics(sourceReads: LocalPluginInventoryRead['sourceReads']) {
  return Object.fromEntries(
    Object.entries(sourceReads ?? {}).flatMap(([source, read]) =>
      read
        ? [
            [
              source,
              {
                status: read.status,
                pluginKeys: read.items?.map(plugin => plugin.spec.source.pluginKey) ?? [],
              },
            ],
          ]
        : []
    )
  )
}

interface ElementMetricsSamplePoint {
  elements?: ReturnType<ReturnType<typeof createElementFrameSampler>>
  clientHeight: number
  clientWidth: number
  scrollHeight: number
  scrollTop: number
  connected: boolean
  height: number
  label: string | null
  left: number
  testIds: string[]
  time: number
  top: number
  visibility: string
  width: number
}

interface ElementMetricsSample {
  done: boolean
  frames: ElementMetricsSamplePoint[]
  startedAt?: number
  stop: () => void
}

interface TestIdPresenceObserver {
  stop: () => {
    matchedTestIds: string[]
    mutationsObserved: number
    connected: boolean
  }
}

let activeScrollStabilitySample: ScrollStabilitySample | null = null
let activeElementMetricsSample: ElementMetricsSample | null = null
let activeTestIdPresenceObserver: TestIdPresenceObserver | null = null

export interface WeworkAutomationBridge {
  version: 1
  isEnabled: true
  isDesktop: () => boolean
  getRuntimeConfig: () => ReturnType<typeof getRuntimeConfig>
  getRoute: () => string
  getControlDiagnostics: typeof getDesktopControlDiagnostics
  navigate: (path: string) => string
  waitForTestId: (testId: string, options?: { timeoutMs?: number }) => Promise<boolean>
  queryTestIds: (prefix?: string) => string[]
  setAuthToken: (token: string) => void
  clearAuthToken: () => void
  clearStorage: () => void
  testLocalModelConnection: (
    input: TestLocalModelConnectionInput
  ) => Promise<TestLocalModelConnectionResult>
  tripLocalModelConnectionCircuitBreaker: (
    input: TestLocalModelConnectionInput
  ) => Promise<TestLocalModelConnectionResult>
}

declare global {
  interface Window {
    __WEWORK_E2E__?: WeworkAutomationBridge
  }
}

export function isWeworkAutomationEnabled(): boolean {
  if (getDesktopE2ERuntimeConfig().disabled === true) return false
  return (
    import.meta.env.MODE === 'e2e' ||
    import.meta.env.VITE_WEWORK_E2E === 'true' ||
    Boolean(getDesktopE2ERuntimeConfig().controlUrl)
  )
}

export function shouldUseNativeProjectDirectoryPicker(): boolean {
  return (
    !isWeworkAutomationEnabled() ||
    import.meta.env.VITE_WEWORK_E2E_NATIVE_DIRECTORY_PICKER === 'true'
  )
}

function desktopControlUrl(): string | null {
  if (getDesktopE2ERuntimeConfig().disabled === true) return null
  const value =
    getDesktopE2ERuntimeConfig().controlUrl ??
    import.meta.env.VITE_WEWORK_DESKTOP_E2E_CONTROL_URL?.trim()
  return value ? value.replace(/\/+$/, '') : null
}

function desktopControlHeaders(): HeadersInit | undefined {
  if (getDesktopE2ERuntimeConfig().disabled === true) return undefined
  const token =
    getDesktopE2ERuntimeConfig().controlToken ??
    import.meta.env.VITE_WEWORK_DESKTOP_E2E_CONTROL_TOKEN?.trim()
  return token ? { Authorization: `Bearer ${token}` } : undefined
}

function normalizeAppPath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`
}

function dispatchNavigationEvents() {
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.dispatchEvent(new CustomEvent('wework:e2e:navigation'))
}

function embeddedBrowserStorageInput(command: DesktopControlCommand) {
  const input = JSON.parse(command.value ?? '{}') as {
    key?: string
    label?: string
    value?: string
  }
  if (!input.label?.trim() || !input.key) {
    throw new Error(`${command.action} requires label and key`)
  }
  return {
    key: input.key,
    label: input.label.trim(),
    value: input.value ?? '',
  }
}

function reloadMainWindowLocalStorageInput(
  command: DesktopControlCommand
): { key: string; value: string } | null {
  if (!command.value || command.value === 'capture') return null
  const input = JSON.parse(command.value) as {
    localStorage?: { key?: string; value?: string }
  }
  if (!input.localStorage) return null
  if (!input.localStorage.key) {
    throw new Error('reloadMainWindow localStorage requires a key')
  }
  return {
    key: input.localStorage.key,
    value: input.localStorage.value ?? '',
  }
}

async function setEmbeddedBrowserLocalStorageItem(command: DesktopControlCommand) {
  const input = embeddedBrowserStorageInput(command)
  return evalEmbeddedBrowserWhenReady<string>(
    command,
    input.label,
    `(localStorage.setItem(${JSON.stringify(input.key)}, ${JSON.stringify(input.value)}), ` +
      `localStorage.getItem(${JSON.stringify(input.key)}))`
  )
}

async function getEmbeddedBrowserLocalStorageItem(command: DesktopControlCommand) {
  const input = embeddedBrowserStorageInput(command)
  return evalEmbeddedBrowserWhenReady<string | null>(
    command,
    input.label,
    `localStorage.getItem(${JSON.stringify(input.key)})`
  )
}

async function setEmbeddedBrowserWindowValue(command: DesktopControlCommand) {
  const input = embeddedBrowserStorageInput(command)
  return evalEmbeddedBrowserWhenReady<string>(
    command,
    input.label,
    `(globalThis[${JSON.stringify(input.key)}] = ${JSON.stringify(input.value)})`
  )
}

async function getEmbeddedBrowserWindowValue(command: DesktopControlCommand) {
  const input = embeddedBrowserStorageInput(command)
  return evalEmbeddedBrowserWhenReady<string | null>(
    command,
    input.label,
    `globalThis[${JSON.stringify(input.key)}] ?? null`
  )
}

async function evalEmbeddedBrowserWhenReady<T>(
  command: DesktopControlCommand,
  label: string,
  expression: string
): Promise<T> {
  const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const startedAt = Date.now()
  let lastError = 'Embedded browser is not ready'
  while (Date.now() - startedAt < timeoutMs) {
    try {
      return await evalEmbeddedBrowserJson<T>(expression, label)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await waitForDesktopControlTick()
    }
  }
  throw new Error(`Timed out evaluating embedded browser "${label}": ${lastError}`)
}

async function captureEmbeddedBrowserWhenReady(command: DesktopControlCommand): Promise<string> {
  const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const startedAt = Date.now()
  const configuredLabel = command.value?.trim()
  let lastError = 'Embedded browser host is not ready'
  while (Date.now() - startedAt < timeoutMs) {
    const label =
      configuredLabel ||
      document.querySelector<HTMLElement>(command.selector)?.dataset.embeddedBrowserLabel?.trim()
    if (!label) {
      await waitForDesktopControlTick()
      continue
    }
    try {
      const page = await evalEmbeddedBrowserJson<{
        readyState: string
        textLength: number
      }>(
        `({
          readyState: document.readyState,
          textLength: (document.body?.innerText ?? '').trim().length
        })`,
        label
      )
      if (page.readyState === 'complete' && page.textLength > 0) {
        return captureEmbeddedBrowserSnapshot(label)
      }
      lastError = `page state is ${page.readyState} with ${page.textLength} visible text characters`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await waitForDesktopControlTick()
  }
  throw new Error(`Timed out capturing embedded browser for "${command.selector}": ${lastError}`)
}

function hasTestId(testId: string): boolean {
  return document.querySelector(`[data-testid="${CSS.escape(testId)}"]`) !== null
}

function waitForTestId(testId: string, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<boolean> {
  if (hasTestId(testId)) {
    return Promise.resolve(true)
  }

  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      observer.disconnect()
      reject(new Error(`Timed out waiting for data-testid="${testId}"`))
    }, timeoutMs)

    const observer = new MutationObserver(() => {
      if (!hasTestId(testId)) {
        return
      }

      window.clearTimeout(timeout)
      observer.disconnect()
      resolve(true)
    })

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-testid'],
    })
  })
}

function queryTestIds(prefix?: string): string[] {
  const elements = Array.from(document.querySelectorAll<HTMLElement>('[data-testid]'))
  const values = elements
    .map(element => element.dataset.testid)
    .filter((value): value is string => Boolean(value))

  return Array.from(
    new Set(prefix ? values.filter(value => value.startsWith(prefix)) : values)
  ).sort()
}

function createLocalModelCircuitBreakerFetcher(): typeof fetch {
  return (async () => {
    throw new Error(LOCAL_MODEL_SEND_CIRCUIT_BREAKER_ERROR)
  }) as typeof fetch
}

function createBridge(): WeworkAutomationBridge {
  return {
    version: 1,
    isEnabled: true,
    isDesktop: isElectronRuntime,
    getRuntimeConfig,
    getRoute: () => stripAppBasePath(window.location.pathname),
    getControlDiagnostics: getDesktopControlDiagnostics,
    navigate: path => {
      const appPath = normalizeAppPath(path)
      const nextPath = joinAppPath(getRuntimeConfig().appBasePath, appPath)
      window.history.pushState(null, '', nextPath)
      dispatchNavigationEvents()
      return stripAppBasePath(window.location.pathname)
    },
    waitForTestId: (testId, options) => waitForTestId(testId, options?.timeoutMs),
    queryTestIds,
    setAuthToken: setToken,
    clearAuthToken: removeToken,
    clearStorage: () => {
      removeToken()
      localStorage.clear()
      sessionStorage.clear()
    },
    testLocalModelConnection,
    tripLocalModelConnectionCircuitBreaker: input =>
      testLocalModelConnection(input, {
        fetcher: createLocalModelCircuitBreakerFetcher(),
        timeoutMs: 1000,
      }),
  }
}

export function seedDesktopE2ELocalModels(
  runtimeConfig: DesktopE2ERuntimeConfig,
  modelServerUrl: string
): boolean {
  const seedLocalModels =
    runtimeConfig.seedLocalModels ?? import.meta.env.VITE_WEWORK_E2E_SEED_LOCAL_MODELS === 'true'
  if (!seedLocalModels) return false
  const localModelsCatalogReady =
    runtimeConfig.localModelsCatalogReady ??
    import.meta.env.VITE_WEWORK_E2E_LOCAL_MODELS_CATALOG_READY === 'true'
  const localModels = [
    {
      id: 'desktop-e2e-responses',
      displayName: 'Desktop E2E Responses',
      modelId: 'desktop-e2e-responses-model',
      apiFormat: 'openai-responses' as const,
      toolProfile: 'function' as const,
      requestPath: '/v1/responses',
    },
    {
      id: 'desktop-e2e-chat',
      displayName: 'Desktop E2E Chat',
      modelId: 'desktop-e2e-chat-model',
      apiFormat: 'openai-chat-completions' as const,
      toolProfile: 'function' as const,
      requestPath: '/v1/chat/completions',
    },
    {
      id: 'desktop-e2e-anthropic',
      displayName: 'Desktop E2E Anthropic',
      modelId: 'desktop-e2e-anthropic-model',
      apiFormat: 'anthropic-messages' as const,
      toolProfile: 'function' as const,
      requestPath: '/v1/messages',
    },
    {
      id: 'desktop-e2e-luna-overseas',
      displayName: 'GPT 5.6 Luna (海外)',
      modelId: 'gpt-5.6-luna',
      apiFormat: 'openai-responses' as const,
      toolProfile: 'custom' as const,
      requestPath: '/v1/responses',
    },
    // The vision proxy must be saved before the primary model that references it.
    {
      id: 'desktop-e2e-vision',
      providerProfileId: 'kimi' as const,
      displayName: 'Desktop E2E Vision',
      modelId: 'kimi-k3',
      apiFormat: 'openai-chat-completions' as const,
      toolProfile: 'function' as const,
      requestPath: '/v1/chat/completions',
      catalogReady: true,
    },
    {
      id: 'desktop-e2e-vision-main',
      providerProfileId: 'deepseek' as const,
      displayName: 'Desktop E2E DeepSeek Pro Vision Main',
      modelId: 'deepseek-v4-pro',
      apiFormat: 'openai-responses' as const,
      toolProfile: 'function' as const,
      requestPath: '/v1/responses',
      contextWindow: 1_048_576,
      webSearchMode: 'live' as const,
      codexCatalogModelId: 'wework-deepseek-v4-pro',
      visionModelConfigId: 'desktop-e2e-vision',
      catalogReady: true,
    },
  ]
  const providerOwnedModelIds = new Set(getProviderModelConfigs().map(model => model.id))
  // saveLocalModelConfig validates vision proxies against standalone storage.
  const standaloneModelIds = new Set(
    listLegacyLocalModelConfigs()
      .filter(model => model.enabled)
      .map(model => model.id)
  )
  for (const model of localModels) {
    if (providerOwnedModelIds.has(model.id)) continue
    const visionModelConfigId =
      'visionModelConfigId' in model ? model.visionModelConfigId : undefined
    if (visionModelConfigId && !standaloneModelIds.has(visionModelConfigId)) {
      console.warn(
        `[Wework] Skipping E2E model fixture ${model.id}: its vision proxy ${visionModelConfigId} is not an enabled standalone model.`
      )
      continue
    }
    saveLocalModelConfig({
      catalogReady: localModelsCatalogReady || undefined,
      ...model,
      baseUrl: modelServerUrl,
      apiKey: 'wework-e2e-test-key',
      enabled: true,
    })
    standaloneModelIds.add(model.id)
  }
  saveLocalUserPreferences({
    wework_new_chat_model_selection: {
      modelName: 'gpt-5.4',
      modelType: 'runtime',
      options: {},
    },
  })
  return true
}

function resolveDesktopE2ECloudBackendUrl(runtimeConfig: DesktopE2ERuntimeConfig) {
  return runtimeConfig.cloudBackendUrl ?? import.meta.env.VITE_WEWORK_E2E_CLOUD_BACKEND_URL?.trim()
}

function resolveDesktopE2EModelServerUrl(
  runtimeConfig: DesktopE2ERuntimeConfig,
  backendUrl?: string
) {
  return (
    runtimeConfig.modelServerUrl ??
    import.meta.env.VITE_WEWORK_E2E_MODEL_SERVER_URL?.trim() ??
    backendUrl
  )
}

async function seedDesktopE2ECloudConnection(
  runtimeConfig: DesktopE2ERuntimeConfig,
  restoreNativeProfile = false
) {
  const backendUrl = resolveDesktopE2ECloudBackendUrl(runtimeConfig)
  if (!backendUrl) return null
  const nativeProfile = restoreNativeProfile
    ? normalizeStoredCloudConnection((await getAppPreferences()).cloudConnection)
    : null
  const config = normalizeCloudBackendUrl(
    nativeProfile?.backendUrl ?? backendUrl,
    nativeProfile?.socketBaseUrlOverride ?? nativeProfile?.socketBaseUrl
  )
  const token = runtimeConfig.cloudToken ?? import.meta.env.VITE_WEWORK_E2E_CLOUD_TOKEN?.trim()
  const response = await fetch(`${config.apiBaseUrl}/users/me`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw await cloudIdentityFailure(response, `${config.apiBaseUrl}/users/me`)
  const user = await response.json()
  const connection = {
    ...config,
    ...(nativeProfile?.socketBaseUrlOverride
      ? { socketBaseUrlOverride: nativeProfile.socketBaseUrlOverride }
      : {}),
    webUrl: nativeProfile?.webUrl ?? config.backendUrl,
    user,
    connectedAt: new Date().toISOString(),
  }
  // The provider restores this runtime home's native preferences after bootstrap.
  await updateAppPreferences({ cloudConnection: connection })
  saveStoredCloudConnection(connection)
  return connection
}

async function seedDesktopE2ELocalModelRuntime(
  runtimeConfig: DesktopE2ERuntimeConfig
): Promise<void> {
  const backendUrl = resolveDesktopE2ECloudBackendUrl(runtimeConfig)
  const modelServerUrl = resolveDesktopE2EModelServerUrl(runtimeConfig, backendUrl)
  if (modelServerUrl) {
    if (seedDesktopE2ELocalModels(runtimeConfig, modelServerUrl)) {
      // Seeding occurs after normal bootstrap. Await the real migration save and
      // native Executor synchronization before advertising automation readiness.
      await reloadProviderConfiguration()
      const configurationError = getProviderConfigurationState().error
      if (configurationError) throw new Error(configurationError)
    }
  }
}

let desktopE2ELocalModelSeed: Promise<void> = Promise.resolve()

export function waitForDesktopE2ELocalModelSeed(): Promise<void> {
  return desktopE2ELocalModelSeed
}

export async function seedDesktopE2ERuntime(
  beforeSeed: Promise<void> = Promise.resolve()
): Promise<void> {
  const runtimeConfig = beforeSeed.catch(() => undefined).then(() => getDesktopE2ERuntimeConfig())
  desktopE2ELocalModelSeed = runtimeConfig.then(seedDesktopE2ELocalModelRuntime)
  // Each fixture has its own readiness. Let both settle before mounting the app.
  const [localModels, cloud] = await Promise.allSettled([
    desktopE2ELocalModelSeed,
    runtimeConfig.then(config => seedDesktopE2ECloudConnection(config, true)),
  ])
  if (localModels.status === 'rejected' && cloud.status === 'rejected') {
    throw new AggregateError(
      [localModels.reason, cloud.reason],
      'E2E model setup and cloud connection both failed'
    )
  }
  if (localModels.status === 'rejected') throw localModels.reason
  if (cloud.status === 'rejected') throw cloud.reason
}

export async function installWeworkAutomationBridge(
  beforeSeed: Promise<void> = Promise.resolve()
): Promise<void> {
  if (!isWeworkAutomationEnabled() || typeof window === 'undefined') {
    return
  }

  // Startup assets can fill the default buffer before a failure snapshot is requested.
  performance.setResourceTimingBufferSize(10_000)
  if (isDesktopRuntime()) {
    await loadDesktopE2ERuntimeConfig()
    installLocalHarnessDiagnostics()
  }
  installDesktopE2EClipboard()
  // Recovery controls connect before seeding; model commands must await its owner snapshot.
  const runtimeSeed = seedDesktopE2ERuntime(beforeSeed)
  window.__WEWORK_E2E__ = createBridge()
  installDesktopControlClient()
  await runtimeSeed
}

function findDesktopControlElements(selector: string): HTMLElement[] {
  const elements: HTMLElement[] = []
  const visit = (root: Document | ShadowRoot) => {
    elements.push(...root.querySelectorAll<HTMLElement>(selector))
    root.querySelectorAll<HTMLElement>('*').forEach(element => {
      if (element.shadowRoot) {
        visit(element.shadowRoot)
      }
    })
  }
  visit(document)
  return elements
}

function isWithinDesktopControlElement(element: HTMLElement, ancestorSelector: string): boolean {
  let current: Node | null = element
  while (current) {
    if (current instanceof HTMLElement && current.matches(ancestorSelector)) return true
    if (current.parentNode) {
      current = current.parentNode
      continue
    }
    const root = current.getRootNode()
    current = root instanceof ShadowRoot ? root.host : null
  }
  return false
}

function findDesktopControlElementsWithin(
  selector: string,
  ancestorSelector?: string
): HTMLElement[] {
  const elements = findDesktopControlElements(selector)
  if (!ancestorSelector) return elements
  return elements.filter(element => isWithinDesktopControlElement(element, ancestorSelector))
}

function desktopControlElementText(selector: string, visible = false): string {
  const elements = findDesktopControlElements(selector)
  return (visible ? elements.filter(desktopControlElementVisible) : elements)
    .map(element => element.textContent?.trim() ?? '')
    .filter(Boolean)
    .join('\n')
}

function desktopControlElementMetrics(
  selector: string,
  includeText = false,
  attributeNames: readonly string[] = [],
  includeSelection = false
): string {
  const elements = findDesktopControlElements(selector)
  return JSON.stringify(
    elements.map(element => {
      const rect = element.getBoundingClientRect()
      return {
        ...(includeText
          ? { testId: element.dataset.testid ?? null, text: element.textContent?.trim() ?? '' }
          : {}),
        ...(attributeNames.length
          ? {
              attributes: Object.fromEntries(
                attributeNames.map(name => [name, element.getAttribute(name)])
              ),
              rendered: desktopControlElementRendered(element),
              visible: desktopControlElementVisible(element),
            }
          : {}),
        bottom: rect.bottom,
        clientHeight: element.clientHeight,
        clientWidth: element.clientWidth,
        devicePixelRatio: window.devicePixelRatio,
        height: rect.height,
        left: rect.left,
        right: rect.right,
        scrollHeight: element.scrollHeight,
        scrollLeft: element.scrollLeft,
        scrollOrigin: element.dataset.scrollOrigin === 'bottom' ? 'bottom' : 'top',
        scrollTop: element.scrollTop,
        scrollWidth: element.scrollWidth,
        top: rect.top,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
        width: rect.width,
        ...readElementVisibility(element),
        ...(includeSelection ? { selection: readSelectionVisibility(element) } : {}),
      }
    })
  )
}

async function sampleRapidMarkdownWindowing(command: DesktopControlCommand): Promise<string> {
  const scroller = findDesktopControlElements(command.selector)[0]
  if (!scroller) throw new Error(`Unable to find selector "${command.selector}"`)
  const options = JSON.parse(command.value ?? '{}') as {
    contentSelector?: string
    framesPerRatio?: number
    ratios?: number[]
    scrollbarSelector?: string
  }
  const contentSelector = options.contentSelector?.trim()
  if (!contentSelector) {
    throw new Error('sampleRapidMarkdownWindowing requires contentSelector')
  }
  const ratios = options.ratios ?? []
  if (
    ratios.length === 0 ||
    ratios.some(ratio => !Number.isFinite(ratio) || ratio < 0 || ratio > 1)
  ) {
    throw new Error('sampleRapidMarkdownWindowing requires ratios between 0 and 1')
  }
  const framesPerRatio = options.framesPerRatio ?? 4
  if (!Number.isInteger(framesPerRatio) || framesPerRatio < 1 || framesPerRatio > 60) {
    throw new Error('sampleRapidMarkdownWindowing requires framesPerRatio between 1 and 60')
  }
  const track = options.scrollbarSelector
    ? findDesktopControlElements(options.scrollbarSelector)[0]
    : null
  const thumb = track?.querySelector<HTMLElement>(
    '[data-testid="desktop-workbench-scrollbar-thumb"]'
  )
  if (options.scrollbarSelector && (!track || !thumb))
    throw new Error('The requested scrollbar is missing')
  let pointerY: number | null = null
  let pointerOffset = 0

  const nextFrame = () =>
    new Promise<number>(resolve => window.requestAnimationFrame(time => resolve(time)))
  const previousLayouts = new WeakMap<HTMLElement, { height: number; visible: boolean }>()
  let maxChunkHeightDelta = 0
  let maxVisibleChunkHeightDelta = 0
  let startedAt = 0
  const capture = (time: number, ratio: number, frame: number) => {
    const viewport = scroller.getBoundingClientRect()
    const chunks = Array.from(scroller.querySelectorAll<HTMLElement>(contentSelector))
    let chunkCount = 0
    let placeholderChunkCount = 0
    let visibleChunkCount = 0
    let visiblePlaceholderCount = 0
    let visibleRichChunkCount = 0
    let hasVisibleText = false
    let frameHeightDelta = 0
    let frameVisibleHeightDelta = 0
    for (const chunk of chunks) {
      const bounds = chunk.getBoundingClientRect()
      if (bounds.height <= 0 || bounds.width <= 0) {
        previousLayouts.delete(chunk)
        continue
      }
      chunkCount += 1
      const visible =
        bounds.bottom > viewport.top &&
        bounds.top < viewport.bottom &&
        bounds.right > viewport.left &&
        bounds.left < viewport.right
      const placeholder = chunk.hasAttribute('data-markdown-window-placeholder')
      if (placeholder) placeholderChunkCount += 1
      const previous = previousLayouts.get(chunk)
      if (previous) {
        const delta = Math.abs(bounds.height - previous.height)
        frameHeightDelta = Math.max(frameHeightDelta, delta)
        if (visible && previous.visible) {
          frameVisibleHeightDelta = Math.max(frameVisibleHeightDelta, delta)
        }
      }
      previousLayouts.set(chunk, { height: bounds.height, visible })
      if (!visible) continue
      visibleChunkCount += 1
      if (placeholder) visiblePlaceholderCount += 1
      else if (chunk.childElementCount > 0) visibleRichChunkCount += 1
      if (hasVisibleText) continue
      // A chunk's textContent can be nonempty while its visible portion is blank.
      // Sample actual text rectangles without returning any transcript text.
      const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      let textNode = walker.nextNode()
      while (textNode) {
        if (
          textNode.textContent?.trim() &&
          textNode.parentElement &&
          window.getComputedStyle(textNode.parentElement).visibility === 'visible'
        ) {
          range.selectNodeContents(textNode)
          hasVisibleText = Array.from(range.getClientRects()).some(
            rect =>
              rect.bottom > Math.max(viewport.top, bounds.top) &&
              rect.top < Math.min(viewport.bottom, bounds.bottom) &&
              rect.right > Math.max(viewport.left, bounds.left) &&
              rect.left < Math.min(viewport.right, bounds.right) &&
              rect.height > 0 &&
              rect.width > 0
          )
          if (hasVisibleText) break
        }
        textNode = walker.nextNode()
      }
    }
    maxChunkHeightDelta = Math.max(maxChunkHeightDelta, frameHeightDelta)
    maxVisibleChunkHeightDelta = Math.max(maxVisibleChunkHeightDelta, frameVisibleHeightDelta)
    const thumbBounds = thumb?.getBoundingClientRect()
    return {
      ratio,
      frame,
      time: time - startedAt,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      viewportTop: viewport.top,
      viewportHeight: viewport.height,
      chunkCount,
      placeholderChunkCount,
      richChunkCount: chunkCount - placeholderChunkCount,
      visibleChunkCount,
      visiblePlaceholderCount,
      visibleRichChunkCount,
      hasVisibleText,
      maxChunkHeightDelta: frameHeightDelta,
      maxVisibleChunkHeightDelta: frameVisibleHeightDelta,
      scrollbarPointerY: pointerY,
      scrollbarGrabOffset: pointerOffset,
      scrollbarThumbTop: thumbBounds?.top ?? null,
      scrollbarPointerError:
        thumbBounds && pointerY !== null
          ? Math.abs(thumbBounds.top + pointerOffset - pointerY)
          : null,
    }
  }

  startedAt = await nextFrame()
  // Navigation can move the thumb during that frame; grab its current physical point.
  const pointer = thumb ? { ...desktopControlEventOptions(thumb), buttons: 1 } : null
  pointerOffset = thumb && pointer ? pointer.clientY! - thumb.getBoundingClientRect().top : 0
  pointerY = pointer?.clientY ?? null
  const initial = capture(startedAt, 1, 0)
  const samples: ReturnType<typeof capture>[] = []
  if (thumb && pointer) dispatchDesktopControlPointerEvent(thumb, 'pointerdown', pointer)
  try {
    for (const ratio of ratios) {
      await nextFrame()
      const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const nextScrollTop = maximum * ratio
      const currentScrollTop = scroller.scrollTop
      if (track && thumb && pointer) {
        const movement = {
          ...pointer,
          clientY:
            track.getBoundingClientRect().top +
            pointerOffset +
            ratio * (track.clientHeight - thumb.getBoundingClientRect().height),
        }
        pointerY = movement.clientY
        dispatchDesktopControlPointerEvent(track, 'pointermove', movement)
      } else {
        scroller.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            composed: true,
            deltaY: nextScrollTop < currentScrollTop ? -120 : 120,
          })
        )
        scroller.scrollTop = nextScrollTop
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      }
      // Do not accept synchronous placeholder content in the turn that scrolls.
      for (let frame = 1; frame <= framesPerRatio; frame += 1) {
        samples.push(capture(await nextFrame(), ratio, frame))
      }
    }
  } finally {
    if (track && pointer)
      dispatchDesktopControlPointerEvent(track, 'pointerup', { ...pointer, buttons: 0 })
  }
  return JSON.stringify({
    initial,
    samples,
    frameCount: samples.length,
    maxChunkHeightDelta,
    maxVisibleChunkHeightDelta,
  })
}

function desktopControlSnapshot(selector = 'body'): string {
  const root = findDesktopControlElements(selector)[0]
  if (!root) throw new Error(`Unable to find selector "${selector}"`)
  const testIdElements = [
    ...(root.dataset.testid ? [root] : []),
    ...Array.from(root.querySelectorAll<HTMLElement>('[data-testid]')),
  ]
  const testIds = testIdElements
    .map(element => element.dataset.testid)
    .filter((testId): testId is string => Boolean(testId))

  return JSON.stringify({
    location: window.location.href,
    text: root.innerText,
    testIds: Array.from(new Set(testIds)).sort(),
    browserPanels: Array.from(
      root.querySelectorAll<HTMLElement>('[data-testid="workspace-browser-panel"]')
    ).map(panel => ({
      label: panel.dataset.embeddedBrowserLabel ?? null,
      hidden: panel.classList.contains('hidden'),
      parentHidden: panel.parentElement?.classList.contains('hidden') ?? null,
      address:
        panel.querySelector<HTMLInputElement>('[data-testid="workspace-browser-url-input"]')
          ?.value ?? null,
    })),
    selectedRightWorkspaceTabs: Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-testid="right-workspace-tabbar"] [role="tab"][aria-selected="true"]'
      )
    ).map(tab => tab.dataset.testid ?? null),
  })
}

function desktopControlTestIdOrder(selector = 'body'): string {
  const root = findDesktopControlElements(selector)[0]
  if (!root) throw new Error(`Unable to find selector "${selector}"`)
  const testIdElements = [
    ...(root.dataset.testid ? [root] : []),
    ...Array.from(root.querySelectorAll<HTMLElement>('[data-testid]')),
  ]
  const testIds = testIdElements
    .map(element => element.dataset.testid)
    .filter((testId): testId is string => Boolean(testId))

  return JSON.stringify(Array.from(new Set(testIds)))
}

function quiesceElectronTerminalCaptureSurfaces(): () => void {
  const restores: Array<() => void> = []
  document.querySelectorAll<HTMLElement>('.xterm-screen').forEach(screen => {
    const accessibilityTree = screen.parentElement?.querySelector<HTMLElement>(
      '.xterm-accessibility-tree'
    )
    const accessibleRows = accessibilityTree
      ? Array.from(accessibilityTree.querySelectorAll<HTMLElement>('[role="listitem"]'))
          .map(row => row.textContent ?? '')
          .filter(row => row.trim().length > 0)
      : []
    const renderedRows = Array.from(screen.querySelectorAll<HTMLElement>('.xterm-rows > div')).map(
      row => row.textContent ?? ''
    )
    const rows = (accessibleRows.length > 0 ? accessibleRows : renderedRows).join('\n')
    const mirror = document.createElement('pre')
    const rowContainer = screen.querySelector<HTMLElement>('.xterm-rows')
    const style = window.getComputedStyle(rowContainer ?? screen)
    mirror.textContent = rows
    mirror.setAttribute('aria-hidden', 'true')
    Object.assign(mirror.style, {
      background: style.backgroundColor,
      color: style.color,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      inset: '0',
      lineHeight: style.lineHeight,
      margin: '0',
      overflow: 'hidden',
      padding: '0',
      pointerEvents: 'none',
      position: 'absolute',
      whiteSpace: 'pre',
      zIndex: '2147483647',
    })
    screen.parentElement?.appendChild(mirror)
    const previousVisibility = screen.style.visibility
    screen.style.visibility = 'hidden'
    restores.push(() => {
      screen.style.visibility = previousVisibility
      mirror.remove()
    })
  })
  return () => restores.toReversed().forEach(restore => restore())
}

async function captureDesktopControlScreenshot(selector: string): Promise<string> {
  const resumeTerminalEvents = suspendDshTerminalEventDelivery()
  const restoreTerminalSurfaces = quiesceElectronTerminalCaptureSurfaces()
  try {
    await new Promise<void>(resolve => window.setTimeout(resolve, 100))
    const snapshot = await invokeDesktopHost<string>('e2e.capturePrimaryView', {
      windowLabel: getDesktopWindowLabel(),
    })
    const element = findDesktopControlElements(selector)[0]
    if (!element) throw new Error(`Unable to find selector "${selector}"`)
    return element === document.body
      ? snapshot
      : cropDesktopControlScreenshot(snapshot, element.getBoundingClientRect())
  } finally {
    restoreTerminalSurfaces()
    resumeTerminalEvents()
  }
}

async function cropDesktopControlScreenshot(snapshot: string, rect: DOMRect): Promise<string> {
  const image = await loadDesktopControlScreenshot(snapshot)
  const scaleX = image.naturalWidth / window.innerWidth
  const scaleY = image.naturalHeight / window.innerHeight
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(rect.width * scaleX))
  canvas.height = Math.max(1, Math.round(rect.height * scaleY))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to create screenshot canvas context')
  context.drawImage(
    image,
    Math.round(rect.left * scaleX),
    Math.round(rect.top * scaleY),
    canvas.width,
    canvas.height,
    0,
    0,
    canvas.width,
    canvas.height
  )
  return canvas.toDataURL('image/png')
}

function loadDesktopControlScreenshot(snapshot: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('Unable to decode main webview snapshot'))
    image.src = snapshot
  })
}

function desktopControlElementEnabled(element: HTMLElement): boolean {
  if (element.getAttribute('aria-disabled') === 'true') return false
  return !('disabled' in element) || !(element as HTMLButtonElement).disabled
}

function desktopControlElementRendered(element: HTMLElement): boolean {
  let current: HTMLElement | null = element
  while (current) {
    const style = window.getComputedStyle(current)
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      current.getAttribute('aria-hidden') === 'true'
    ) {
      return false
    }
    current = current.parentElement
  }

  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function desktopControlElementVisible(element: HTMLElement): boolean {
  if (!desktopControlElementRendered(element)) return false

  const rect = element.getBoundingClientRect()
  return !(
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= window.innerHeight ||
    rect.left >= window.innerWidth
  )
}

async function expandDesktopProcessingSummaries(): Promise<string> {
  const clickCollapsed = (selector: string) => {
    const buttons = findDesktopControlElements(selector).filter(desktopControlElementEnabled)
    buttons.forEach(button => button.click())
    return buttons.length
  }

  const finalCount = clickCollapsed(
    '[data-testid="final-processing-toggle"][aria-expanded="false"]'
  )
  await waitForDesktopControlTick()
  const summaryCount = clickCollapsed(
    '[data-testid="processing-summary-toggle"][aria-expanded="false"]'
  )
  await waitForDesktopControlTick()
  return JSON.stringify({ finalCount, summaryCount })
}

async function waitForDesktopControlTick(): Promise<void> {
  await new Promise<void>(resolve => window.setTimeout(resolve, 16))
}

async function sampleDesktopControlPresence(selector: string, durationMs: number): Promise<string> {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error('Presence sampling requires a finite positive durationMs')
  }
  const startedAt = performance.now()
  let maxCount = 0
  let samples = 0
  while (performance.now() - startedAt < durationMs) {
    maxCount = Math.max(maxCount, findDesktopControlElements(selector).length)
    samples += 1
    await waitForDesktopControlTick()
  }
  return JSON.stringify({ observed: maxCount > 0, maxCount, samples })
}

function desktopControlEventOptions(element: HTMLElement) {
  const rect = element.getBoundingClientRect()
  const clientX = Math.max(0, Math.floor(rect.left + rect.width / 2))
  const clientY = Math.max(0, Math.floor(rect.top + rect.height / 2))
  return {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    composed: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
  }
}

function dispatchDesktopControlPointerEvent(
  element: EventTarget,
  type: string,
  options: MouseEventInit & PointerEventInit
) {
  if (typeof PointerEvent === 'function' && type.startsWith('pointer')) {
    return element.dispatchEvent(new PointerEvent(type, options))
  }
  return element.dispatchEvent(new MouseEvent(type.replace(/^pointer/, 'mouse'), options))
}

function hoverDesktopControlElement(selector: string): string {
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  element.scrollIntoView({ block: 'center', inline: 'center' })
  const options = desktopControlEventOptions(element)
  for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove']) {
    dispatchDesktopControlPointerEvent(element, type, options)
  }
  return element.textContent?.trim() ?? ''
}

function focusDesktopControlElement(selector: string): string {
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  const previousTarget = document.activeElement
  element.focus()
  // Background Electron windows update activeElement without emitting focusin.
  // Deliver the same renderer focus transition without activating the OS window.
  if (previousTarget !== element && !document.hasFocus()) {
    element.dispatchEvent(
      new FocusEvent('focusin', { bubbles: true, composed: true, relatedTarget: previousTarget })
    )
  }
  return element.textContent?.trim() ?? ''
}

function leaveDesktopControlElement(selector: string, targetSelector?: string): string {
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  const options = desktopControlEventOptions(element)
  for (const type of ['pointerout', 'pointerleave', 'mouseout', 'mouseleave']) {
    dispatchDesktopControlPointerEvent(element, type, options)
  }
  // Keep a pointer handoff within one renderer turn. Control transport gaps
  // can otherwise exceed the production hover dismissal delay.
  if (targetSelector) hoverDesktopControlElement(targetSelector)
  return element.textContent?.trim() ?? ''
}

function moveDesktopControlPointer(command: DesktopControlCommand): string {
  const selector = command.target ?? command.selector
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  const options = desktopControlEventOptions(element)
  dispatchDesktopControlPointerEvent(element, 'pointermove', options)
  element.dispatchEvent(new MouseEvent('mousemove', options))
  return element.textContent?.trim() ?? ''
}

function pressDesktopControlPointer(selector: string, click = false): string {
  const elements = findDesktopControlElements(selector)
  const element = click ? elements.find(desktopControlElementVisible) : elements[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  if (click && !desktopControlElementEnabled(element))
    throw new Error(`Pointer target is disabled: "${selector}"`)
  const options = desktopControlEventOptions(element)
  dispatchDesktopControlPointerEvent(element, 'pointerdown', options)
  dispatchDesktopControlPointerEvent(element, 'pointerup', options)
  if (click) {
    if (!element.isConnected) throw new Error(`Pointer target detached before click: "${selector}"`)
    if (!desktopControlElementEnabled(element))
      throw new Error(`Pointer target is disabled: "${selector}"`)
    element.click()
  }
  return element.textContent?.trim() ?? ''
}

async function pressDesktopControlKey(selector: string, key: string): Promise<string> {
  const target = findDesktopControlElements(selector)[0]
  if (!target) throw new Error(`Unable to find selector "${selector}"`)
  // Modal triggers become inert. Keyboard events belong to the active popup.
  const popup =
    target.closest('[inert]') && target.getAttribute('aria-expanded') === 'true'
      ? target.ownerDocument.getElementById(target.getAttribute('aria-controls') ?? '')
      : null
  const active = target.ownerDocument.activeElement
  const element =
    popup && active instanceof HTMLElement && popup.contains(active) ? active : (popup ?? target)
  element.focus()
  const keyboardEvent = parseDesktopControlKey(key)
  recordComposerSubmitModel(element, keyboardEvent)
  for (const type of ['keydown', 'keyup']) {
    element.dispatchEvent(
      new KeyboardEvent(type, { ...keyboardEvent, bubbles: true, cancelable: true })
    )
  }
  await waitForDesktopControlTick()
  return element.textContent?.trim() ?? ''
}

async function pressNativeDesktopControlKey(
  selector: string,
  key: string,
  phase: 'press' | 'down' | 'up' = 'press',
  measurement?: { selector: string; timeoutMs?: number }
): Promise<string> {
  const windowLabel = getDesktopWindowLabel()
  recordNativeTerminalKey('focus-requested', key, findDesktopControlElements(selector)[0] ?? null)
  const startedAt = Date.now()
  const trace = (stage: string) =>
    console.info(
      `[desktop-e2e-key] ${JSON.stringify({ stage, key, phase, windowLabel, elapsedMs: Date.now() - startedAt })}`
    )
  trace('focus-start')
  await invokeDesktopHost(windowLabel === 'main' ? 'e2e.focusMainWindow' : 'e2e.focusWindow', {
    windowLabel,
  })
  trace('focus-complete')
  const element = findDesktopControlElements(selector)[0]
  if (!element || element.matches(':disabled')) throw new Error('Keyboard target is unavailable')
  element.scrollIntoView({ block: 'center', inline: 'nearest' })
  element.focus()
  if (desktopControlDeepActiveElement() !== element) {
    throw new Error(
      `Keyboard target could not receive focus: ${JSON.stringify({
        selector,
        className: element.className,
        connected: element.isConnected,
        tabIndex: element.tabIndex,
        overflowY: getComputedStyle(element).overflowY,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        activeTagName: desktopControlDeepActiveElement()?.tagName,
      })}`
    )
  }
  recordNativeTerminalKey('target-focused', key, element)
  const eventType = phase === 'up' ? 'keyup' : 'keydown'
  const expectedKey = parseDesktopControlKey(key).key
  const viewportTarget = measurement ? findDesktopControlElements(measurement.selector)[0] : null
  if (measurement && !viewportTarget) throw new Error('Native viewport target is unavailable')
  const observation = viewportTarget
    ? createNativeKeyObservation(element, () => readNativeTerminalViewport(viewportTarget))
    : null
  const recordKey = (event: KeyboardEvent) => {
    recordNativeTerminalKey('native-event', key, element, event)
    if (event.type === 'keydown' && event.target === element) {
      recordComposerSubmitModel(element, event)
    }
    if (event.key === expectedKey) observation?.record(event)
  }
  window.addEventListener(eventType, recordKey, true)
  try {
    trace('key-start')
    await sendNativeKeyAndWait(element, phase, () =>
      invokeDesktopHost('e2e.pressKey', { windowLabel, key, phase, focus: false })
    )
    recordNativeTerminalKey('host-acknowledged', key, element)
    recordNativeTerminalKey('after-native-key', key, element)
    trace('key-observed')
  } finally {
    window.removeEventListener(eventType, recordKey, true)
  }
  if (!observation || !viewportTarget)
    return desktopControlDeepActiveElement()?.getAttribute('data-testid') ?? ''
  const viewportBefore = observation.result()
  // Native key delivery can precede xterm's asynchronous scroll notification.
  const viewportAfter =
    key === 'Shift+PageUp'
      ? await waitForNativeTerminalPageUp(
          viewportTarget,
          viewportBefore,
          startedAt + (measurement?.timeoutMs ?? 10_000)
        )
      : readNativeTerminalViewport(viewportTarget)
  return JSON.stringify({ viewportBefore, viewportAfter })
}

async function measureNativeKeyReveal(command: DesktopControlCommand): Promise<string> {
  const viewport = findDesktopControlElements(command.target ?? '')[0]
  const attribute = 'data-show-task-numbers'
  if (!viewport || viewport.hasAttribute(attribute)) {
    throw new Error('Task shortcut numbers must be hidden before the native keydown')
  }
  const key = command.key ?? ''
  const expectedKey = parseDesktopControlKey(key).key
  let keydownAt: number | undefined
  const observeKeydown = (event: KeyboardEvent) => {
    if (event.isTrusted && event.key === expectedKey) keydownAt ??= performance.now()
  }
  let resolveReveal!: (elapsedMs: number) => void
  let rejectReveal!: (error: Error) => void
  const reveal = new Promise<number>((resolve, reject) => {
    resolveReveal = resolve
    rejectReveal = reject
  })
  const observer = new MutationObserver(() => {
    if (viewport.hasAttribute(attribute)) {
      resolveReveal(keydownAt === undefined ? -1 : performance.now() - keydownAt)
    }
  })
  window.addEventListener('keydown', observeKeydown, true)
  observer.observe(viewport, { attributes: true, attributeFilter: [attribute] })
  const timeout = window.setTimeout(
    () => rejectReveal(new Error('Task shortcut numbers did not appear after native keydown')),
    command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  )
  try {
    const [, elapsedMs] = await Promise.all([
      pressNativeDesktopControlKey(command.selector, key, 'down'),
      reveal,
    ])
    return String(Math.round(elapsedMs))
  } finally {
    window.clearTimeout(timeout)
    observer.disconnect()
    window.removeEventListener('keydown', observeKeydown, true)
  }
}

let activeDesktopControlPointer: {
  element: HTMLElement
  options: MouseEventInit & PointerEventInit
} | null = null

function startDesktopControlPointer(selector: string): string {
  if (activeDesktopControlPointer) throw new Error('A desktop control pointer is already active')
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  element.scrollIntoView({ block: 'center', inline: 'center' })
  element.focus()
  const options = { ...desktopControlEventOptions(element), buttons: 1 }
  dispatchDesktopControlPointerEvent(element, 'pointerdown', options)
  activeDesktopControlPointer = { element, options }
  return element.textContent?.trim() ?? ''
}

function endDesktopControlPointer(): string {
  const activePointer = activeDesktopControlPointer
  if (!activePointer) throw new Error('No desktop control pointer is active')
  try {
    dispatchDesktopControlPointerEvent(activePointer.element, 'pointerup', {
      ...activePointer.options,
      buttons: 0,
    })
    return activePointer.element.textContent?.trim() ?? ''
  } finally {
    activeDesktopControlPointer = null
  }
}

let activeDesktopControlDrag: {
  endOptions: MouseEventInit & PointerEventInit
  sourceElement: HTMLElement
  sourceText: string
  targetSelector: string
} | null = null

function desktopControlDeepActiveElement(): HTMLElement | null {
  let activeElement: Element | null = document.activeElement
  while (activeElement instanceof HTMLElement) {
    const shadowActiveElement = activeElement.shadowRoot?.activeElement
    if (!(shadowActiveElement instanceof HTMLElement)) return activeElement
    activeElement = shadowActiveElement
  }
  return null
}

async function startDesktopControlDrag(command: DesktopControlCommand): Promise<string> {
  if (activeDesktopControlDrag) throw new Error('A desktop control drag is already active')
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  if (!command.target) throw new Error('Drag requires a target selector')
  const target = findDesktopControlElements(command.target)[0]
  if (!target) throw new Error(`Unable to find target selector "${command.target}"`)

  const activeElement = desktopControlDeepActiveElement()
  if (activeElement && activeElement !== element) {
    activeElement.blur()
    await waitForDesktopControlTick()
  }
  const startOptions = { ...desktopControlEventOptions(element), buttons: 1 }
  const endOptions = { ...desktopControlEventOptions(target), buttons: 1 }
  const hit = element.ownerDocument.elementFromPoint(startOptions.clientX, startOptions.clientY)
  const layers = Array.from(
    element.ownerDocument.querySelectorAll<HTMLElement>('[data-slot$="-content"][data-open]'),
    layer => ({
      slot: layer.dataset.slot,
      testId: layer.dataset.testid,
      modal: layer.getAttribute('aria-modal'),
      containsSource: layer.contains(element),
    })
  )
  const pressed = dispatchDesktopControlPointerEvent(element, 'pointerdown', startOptions)
  const start = {
    source: command.selector,
    target: command.target,
    start: [startOptions.clientX, startOptions.clientY],
    end: [endOptions.clientX, endOptions.clientY],
    sourceConnected: element.isConnected,
    targetConnected: target.isConnected,
    hitSource: hit !== null && element.contains(hit),
    hitId: hit?.closest('[data-testid]')?.getAttribute('data-testid'),
    defaultPrevented: !pressed,
    layers,
  }
  await waitForDesktopControlTick()
  const moved = dispatchDesktopControlPointerEvent(document, 'pointermove', endOptions)
  dispatchDesktopControlPointerEvent(element, 'pointermove', endOptions)
  await waitForDesktopControlTick()
  dispatchDesktopControlPointerEvent(target, 'pointermove', endOptions)
  await waitForDesktopControlTick()
  console.info(
    `[desktop-e2e-drag-start] ${JSON.stringify({
      ...start,
      moveDefaultPrevented: !moved,
      previews: document.querySelectorAll('[data-drag-preview]').length,
      dragging: element.hasAttribute('data-dragging'),
      pressed: element.getAttribute('aria-pressed'),
    })}`
  )
  activeDesktopControlDrag = {
    endOptions,
    sourceElement: element,
    sourceText: element.textContent?.trim() ?? '',
    targetSelector: command.target,
  }
  return activeDesktopControlDrag.sourceText
}

async function endDesktopControlDrag(command: DesktopControlCommand): Promise<string> {
  const activeDrag = activeDesktopControlDrag
  if (!activeDrag) throw new Error('No desktop control drag is active')
  const startedAt = performance.now()
  const targetSelector = command.target ?? activeDrag.targetSelector
  const target = findDesktopControlElements(targetSelector)[0]
  if (!target) throw new Error(`Unable to find target selector "${targetSelector}"`)
  const endOptions =
    targetSelector === activeDrag.targetSelector
      ? activeDrag.endOptions
      : { ...desktopControlEventOptions(target), buttons: 1 }
  try {
    dispatchDesktopControlPointerEvent(document, 'pointermove', endOptions)
    dispatchDesktopControlPointerEvent(activeDrag.sourceElement, 'pointermove', endOptions)
    dispatchDesktopControlPointerEvent(target, 'pointermove', endOptions)
    await waitForDesktopControlTick()
    const pointerUpStartedAt = performance.now()
    dispatchDesktopControlPointerEvent(document, 'pointerup', { ...endOptions, buttons: 0 })
    dispatchDesktopControlPointerEvent(activeDrag.sourceElement, 'pointerup', {
      ...endOptions,
      buttons: 0,
    })
    const pointerUpDispatchedAt = performance.now()
    if (command.waitForSelector) {
      await waitForDesktopControlElement({
        ...command,
        selector: command.waitForSelector,
        target: undefined,
        visible: true,
      })
      return JSON.stringify({
        durationMs: Math.round(performance.now() - startedAt),
        pointerMoveMs: Math.round(pointerUpStartedAt - startedAt),
        pointerUpDispatchMs: Math.round(pointerUpDispatchedAt - pointerUpStartedAt),
        splitReadyMs: Math.round(performance.now() - pointerUpDispatchedAt),
        sourceText: activeDrag.sourceText,
      })
    }
    return activeDrag.sourceText
  } finally {
    activeDesktopControlDrag = null
  }
}

async function dragDesktopControlElement(command: DesktopControlCommand): Promise<string> {
  await startDesktopControlDrag(command)
  return endDesktopControlDrag(command)
}

async function dragDesktopControlElementBy(command: DesktopControlCommand): Promise<string> {
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  const delta = JSON.parse(command.value ?? '{}') as { x?: number; y?: number }
  const deltaX = Number(delta.x ?? 0)
  const deltaY = Number(delta.y ?? 0)
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
    throw new Error('dragBy requires finite x and y deltas')
  }

  const activeElement = desktopControlDeepActiveElement()
  if (activeElement && activeElement !== element) {
    activeElement.blur()
    await waitForDesktopControlTick()
  }

  const startOptions = { ...desktopControlEventOptions(element), buttons: 1 }
  const endOptions = {
    ...startOptions,
    clientX: Math.max(0, Math.floor(Number(startOptions.clientX ?? 0) + deltaX)),
    clientY: Math.max(0, Math.floor(Number(startOptions.clientY ?? 0) + deltaY)),
  }
  dispatchDesktopControlPointerEvent(element, 'pointerdown', startOptions)
  await waitForDesktopControlTick()
  dispatchDesktopControlPointerEvent(document, 'pointermove', endOptions)
  dispatchDesktopControlPointerEvent(element, 'pointermove', endOptions)
  await waitForDesktopControlTick()
  dispatchDesktopControlPointerEvent(document, 'pointerup', { ...endOptions, buttons: 0 })
  dispatchDesktopControlPointerEvent(element, 'pointerup', { ...endOptions, buttons: 0 })
  await waitForDesktopControlTick()
  return element.textContent?.trim() ?? ''
}

let activeDesktopControlDataTransfer: {
  source: HTMLElement
  transfer: DataTransfer
} | null = null

function dispatchDesktopControlDragEvent(
  element: HTMLElement,
  type: string,
  transfer: DataTransfer
) {
  const rect = element.getBoundingClientRect()
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    composed: true,
  })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  element.dispatchEvent(event)
}

function startDesktopControlDataTransfer(command: DesktopControlCommand): string {
  if (activeDesktopControlDataTransfer) {
    throw new Error('A data-transfer drag is already active')
  }
  const source = findDesktopControlElements(command.selector)[0]
  if (!source) throw new Error(`Unable to find selector "${command.selector}"`)
  const transfer = new DataTransfer()
  dispatchDesktopControlDragEvent(source, 'dragstart', transfer)
  activeDesktopControlDataTransfer = { source, transfer }
  return source.textContent?.trim() ?? ''
}

function endDesktopControlDataTransfer(command: DesktopControlCommand): string {
  const activeDrag = activeDesktopControlDataTransfer
  if (!activeDrag) throw new Error('No data-transfer drag is active')

  try {
    if (!command.target) throw new Error('Data-transfer drag requires a target selector')
    const target = findDesktopControlElements(command.target)[0]
    if (!target) throw new Error(`Unable to find target selector "${command.target}"`)
    dispatchDesktopControlDragEvent(target, 'dragenter', activeDrag.transfer)
    dispatchDesktopControlDragEvent(target, 'dragover', activeDrag.transfer)
    dispatchDesktopControlDragEvent(target, 'drop', activeDrag.transfer)
    return activeDrag.source.textContent?.trim() ?? ''
  } finally {
    dispatchDesktopControlDragEvent(activeDrag.source, 'dragend', activeDrag.transfer)
    activeDesktopControlDataTransfer = null
  }
}

function dragDesktopControlDataTransfer(command: DesktopControlCommand): string {
  startDesktopControlDataTransfer(command)
  return endDesktopControlDataTransfer(command)
}

function hoverDesktopControlDataTransfer(command: DesktopControlCommand): string {
  const activeDrag = activeDesktopControlDataTransfer
  if (!activeDrag) throw new Error('No data-transfer drag is active')
  const target = findDesktopControlElements(command.selector)[0]
  if (!target) throw new Error(`Unable to find selector "${command.selector}"`)
  dispatchDesktopControlDragEvent(target, 'dragenter', activeDrag.transfer)
  dispatchDesktopControlDragEvent(target, 'dragover', activeDrag.transfer)
  return target.textContent?.trim() ?? ''
}

function contextMenuDesktopControlElement(selector: string): string {
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  element.dispatchEvent(
    new MouseEvent('contextmenu', {
      ...desktopControlEventOptions(element),
      button: 2,
      buttons: 0,
    })
  )
  return element.textContent?.trim() ?? ''
}

async function doubleClickDesktopControlElement(selector: string): Promise<string> {
  const dispatchClick = (element: HTMLElement, detail: number) => {
    const pressedOptions = {
      ...desktopControlEventOptions(element),
      button: 0,
      buttons: 1,
      detail,
    }
    const releasedOptions = { ...pressedOptions, buttons: 0 }
    dispatchDesktopControlPointerEvent(element, 'pointerdown', pressedOptions)
    element.dispatchEvent(new MouseEvent('mousedown', pressedOptions))
    dispatchDesktopControlPointerEvent(element, 'pointerup', releasedOptions)
    element.dispatchEvent(new MouseEvent('mouseup', releasedOptions))
    element.dispatchEvent(new MouseEvent('click', releasedOptions))
  }

  const firstElement = findDesktopControlElements(selector)[0]
  if (!firstElement) throw new Error(`Unable to find selector "${selector}"`)
  if (!desktopControlElementEnabled(firstElement)) {
    throw new Error(`Selector "${selector}" is disabled`)
  }
  dispatchClick(firstElement, 1)
  await waitForDesktopControlTick()

  const secondElement = findDesktopControlElements(selector)[0]
  if (!secondElement) throw new Error(`Unable to find selector "${selector}" after first click`)
  if (!desktopControlElementEnabled(secondElement)) {
    throw new Error(`Selector "${selector}" became disabled after first click`)
  }
  dispatchClick(secondElement, 2)
  secondElement.dispatchEvent(
    new MouseEvent('dblclick', {
      ...desktopControlEventOptions(secondElement),
      button: 0,
      buttons: 0,
      detail: 2,
    })
  )
  return secondElement.textContent?.trim() ?? ''
}

async function desktopControlElementValue(element: HTMLElement): Promise<string> {
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    return element.value
  }
  const declaredValue =
    element.getAttribute('data-value') ?? element.firstElementChild?.getAttribute('data-value')
  if (declaredValue !== null && declaredValue !== undefined) return declaredValue
  const selectionValue = await desktopControlSelectionValue(element)
  if (selectionValue !== undefined) return selectionValue
  if (element.isContentEditable) {
    const propertyValue = (element as HTMLElement & { value?: unknown }).value
    if (
      typeof propertyValue === 'string' &&
      element.classList.contains('composer-prosemirror-editor')
    ) {
      return desktopControlComposerDisplayValue(element, propertyValue)
    }
    const blockValues = Array.from(
      element.querySelectorAll<HTMLElement>('.bn-block-content[data-content-type]')
    ).map(block => desktopControlTextWithLineBreaks(block).trim())
    if (blockValues.length > 0) return blockValues.join('\n').trim()
    return element.innerText.replace(/\r\n?/g, '\n').trim()
  }
  return element.textContent?.trim() ?? ''
}

async function waitForDesktopControlElement(
  command: DesktopControlCommand,
  onMatch?: (element: HTMLElement) => string | Promise<string>,
  isEnabled = desktopControlElementEnabled,
  matchesVisibility = desktopControlElementVisible
): Promise<string> {
  const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const startedAt = Date.now()
  let matchedAt: number | null = null

  while (Date.now() - startedAt < timeoutMs) {
    const elements = findDesktopControlElementsWithin(command.selector, command.target)
    if (command.visible === false) {
      const visibleElements = elements.filter(desktopControlElementVisible)
      if (visibleElements.length === 0) {
        matchedAt ??= Date.now()
        if (Date.now() - matchedAt >= (command.stableMs ?? 0)) return ''
      } else {
        matchedAt = null
      }
      await waitForDomChange(document)
      continue
    }

    const matchingElements = command.visible ? elements.filter(matchesVisibility) : elements
    const text = matchingElements.map(element => element.textContent?.trim() ?? '').join('\n')
    const hasExpectedText = !command.text || text.includes(command.text)
    const matchedElement = matchingElements.find(element => !command.enabled || isEnabled(element))
    if (matchedElement && hasExpectedText) {
      matchedAt ??= Date.now()
      if (Date.now() - matchedAt >= (command.stableMs ?? 0)) {
        return onMatch ? onMatch(matchedElement) : text
      }
    } else {
      matchedAt = null
    }
    await waitForDomChange(document)
  }

  const diagnostics = findDesktopControlElementsWithin(command.selector, command.target).map(
    element => ({
      className: element.className,
      dataPresentation: element.dataset.presentation ?? null,
      hidden: element.hidden,
      ariaHidden: element.getAttribute('aria-hidden'),
      enabled: isEnabled(element),
      state: { ...element.dataset },
      rendered: desktopControlElementRendered(element),
      visible: desktopControlElementVisible(element),
      rect: element.getBoundingClientRect().toJSON(),
    })
  )
  throw new Error(
    `Timed out waiting for selector "${command.selector}"${
      command.target ? ` within "${command.target}"` : ''
    }${command.text ? ` containing "${command.text}"` : ''}; matches=${JSON.stringify(diagnostics)}`
  )
}

export async function fillDesktopControlElement(
  element: HTMLElement,
  value: string,
  commandId?: string
) {
  element.focus()

  const ownValueSetter = Object.getOwnPropertyDescriptor(element, 'value')?.set
  if (element instanceof HTMLSelectElement) {
    selectDesktopControlOption(element, value)
    return
  } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const prototype =
      element instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    setter?.call(element, value)
  } else if (ownValueSetter) {
    ownValueSetter.call(element, value)
    return
  } else if (element.isContentEditable) {
    await fillNativeEditor(element, value, waitForDesktopControlTick, commandId)
    return
  } else {
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(element)
    range.collapse(false)
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.execCommand('selectAll', false)
    document.execCommand('insertText', false, value)
  }

  element.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      composed: true,
      data: value,
      inputType: 'insertText',
    })
  )
  element.dispatchEvent(new Event('change', { bubbles: true }))
}

function desktopControlTextWithLineBreaks(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (node instanceof HTMLBRElement) return '\n'
  return Array.from(node.childNodes).map(desktopControlTextWithLineBreaks).join('')
}

function desktopControlComposerDisplayValue(element: HTMLElement, value: string): string {
  let displayValue = value
  let searchOffset = 0
  const tokens = element.querySelectorAll<HTMLElement>(
    '[data-composer-skill-reference], [data-composer-link-url]'
  )
  tokens.forEach(token => {
    const reference =
      token.getAttribute('data-composer-skill-reference') ??
      token.getAttribute('data-composer-link-url')
    if (!reference) return
    const label =
      token.getAttribute('data-composer-skill-label') ??
      token.getAttribute('data-composer-link-label') ??
      token.textContent ??
      reference
    const referenceOffset = displayValue.indexOf(reference, searchOffset)
    if (referenceOffset < 0) return
    displayValue =
      displayValue.slice(0, referenceOffset) +
      label +
      displayValue.slice(referenceOffset + reference.length)
    searchOffset = referenceOffset + label.length
  })
  return displayValue
}

function applyDesktopControlTextSelection(range: Range, target: Element): void {
  const activeElement = desktopControlDeepActiveElement()
  if (activeElement && !activeElement.contains(range.commonAncestorContainer)) {
    activeElement.blur()
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
  target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
}

function selectDesktopControlText(selector: string, value: string): string {
  const elements = findDesktopControlElements(selector)
  const wholeElement = value
    ? elements.find(element => element.textContent?.trim() === value)
    : undefined
  if (wholeElement) {
    const range = document.createRange()
    range.selectNodeContents(wholeElement)
    applyDesktopControlTextSelection(range, wholeElement)
    return value
  }
  let selectedNode: Node | null = null
  let selectedValue = value
  let fallbackNode: Node | null = null
  for (const element of elements) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const text = node.textContent ?? ''
      if (value && text.trim() === value) {
        selectedNode = node
        break
      }
      if (value && !fallbackNode && text.includes(value)) fallbackNode = node
      if (!value && text.trim()) {
        selectedNode = node
        selectedValue = text.trim()
        break
      }
      node = walker.nextNode()
    }
    if (selectedNode) break
  }
  selectedNode ??= fallbackNode
  if (!selectedNode) {
    throw new Error(
      value
        ? `Unable to find text "${value}" inside selector "${selector}"`
        : `Unable to find non-empty text inside selector "${selector}"`
    )
  }

  const start = selectedNode.textContent?.indexOf(selectedValue) ?? -1
  const range = document.createRange()
  range.setStart(selectedNode, start)
  range.setEnd(selectedNode, start + selectedValue.length)
  applyDesktopControlTextSelection(range, selectedNode.parentElement!)
  return selectedValue
}

type XtermAutomationTarget = HTMLElement & {
  __weworkInputForE2E?: (value: string) => void
  __weworkTextForE2E?: () => string
  __weworkSelectTextForE2E?: (value: string) => string
}

function findXtermAutomationTarget(root: HTMLElement | null): XtermAutomationTarget | null {
  if (!root) return null
  const candidates = [root, ...root.querySelectorAll<HTMLElement>('*')]
  return (
    candidates.find(candidate => {
      const target = candidate as XtermAutomationTarget
      return Boolean(
        target.__weworkInputForE2E || target.__weworkTextForE2E || target.__weworkSelectTextForE2E
      )
    }) ?? null
  )
}

function getDesktopControlTerminalText(selector: string): string {
  const terminalRoot = findDesktopControlElements(selector)[0]
  const target = findXtermAutomationTarget(terminalRoot ?? null)
  if (!target?.__weworkTextForE2E) {
    throw new Error(`Unable to locate the xterm text bridge inside "${selector}"`)
  }
  return target.__weworkTextForE2E()
}

function selectDesktopControlTerminalText(selector: string, value: string): string {
  const lines = findDesktopControlElements(selector)
  let line: HTMLElement | undefined
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]?.textContent?.includes(value)) {
      line = lines[index]
      break
    }
  }
  if (!line) throw new Error(`Unable to find terminal text "${value}" inside "${selector}"`)
  const terminalRoot = line.closest<HTMLElement>(
    '[data-testid="embedded-local-terminal"], [data-testid="remote-terminal"]'
  )
  const selectedText =
    findXtermAutomationTarget(terminalRoot)?.__weworkSelectTextForE2E?.(value) ?? ''
  if (selectedText !== value) {
    throw new Error(`Unable to select terminal text "${value}" from the xterm buffer`)
  }
  return selectedText
}

function inputDesktopControlTerminal(selector: string, value: string): string {
  const terminalRoot = findDesktopControlElements(selector)[0]
  const target = findXtermAutomationTarget(terminalRoot ?? null)
  if (!target?.__weworkInputForE2E) {
    throw new Error(`Unable to locate the xterm input bridge inside "${selector}"`)
  }
  target.__weworkInputForE2E(value)
  return value
}

function setDesktopControlSelectionOffset(selector: string, value: string): string {
  const element = findDesktopControlElements(selector)[0]
  if (!element) throw new Error(`Unable to find selector "${selector}"`)
  const trimmedValue = value.trim()
  const offset = Number(trimmedValue)
  if (trimmedValue === '' || !Number.isInteger(offset) || offset < 0) {
    throw new Error('setSelectionOffset requires a non-negative integer')
  }

  element.focus()
  const range = document.createRange()
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let remaining = offset
  let node = walker.nextNode()
  while (node) {
    const length = node.textContent?.length ?? 0
    if (remaining <= length) {
      range.setStart(node, remaining)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return String(offset)
    }
    remaining -= length
    node = walker.nextNode()
  }

  if (offset === 0) {
    range.selectNodeContents(element)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    return '0'
  }
  throw new Error(`Selection offset ${offset} exceeds the text length`)
}

function dropDesktopControlFile(command: DesktopControlCommand): string {
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  const filename = command.filename?.trim()
  if (!filename) throw new Error('dropFile requires a filename')
  const file = createDesktopControlFile(command)
  const transfer = new DataTransfer()
  transfer.items.add(file)
  const event = new DragEvent('drop', {
    bubbles: true,
    cancelable: true,
    composed: true,
  })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  element.dispatchEvent(event)
  return filename
}

function pasteDesktopControlFile(command: DesktopControlCommand): string {
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  const filename = command.filename?.trim()
  if (!filename) throw new Error('pasteFile requires a filename')
  const file = createDesktopControlFile(command)
  const transfer = new DataTransfer()
  transfer.items.add(file)
  const event = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    composed: true,
  })
  Object.defineProperty(event, 'clipboardData', { value: transfer })
  element.dispatchEvent(event)
  return filename
}

function pasteDesktopControlText(command: DesktopControlCommand): string {
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  const text = command.value ?? ''
  const transfer = new DataTransfer()
  transfer.setData(command.mimeType ?? 'text/plain', text)
  const event = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    composed: true,
  })
  Object.defineProperty(event, 'clipboardData', { value: transfer })
  element.focus()
  element.dispatchEvent(event)
  return text
}

async function dispatchDesktopControlPaths(
  command: DesktopControlCommand,
  eventType: 'drop' | 'paste'
): Promise<string> {
  const element = findDesktopControlElements(command.selector)[0]
  if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
  const descriptors = JSON.parse(command.value ?? '[]') as Array<{
    uri: string
    name: string
    mimeType?: string
    isDirectory?: boolean
  }>
  if (descriptors.length === 0) {
    throw new Error(
      `${eventType === 'drop' ? 'dropPaths' : 'pastePaths'} requires at least one path`
    )
  }

  const transfer = new DataTransfer()
  for (const descriptor of descriptors) {
    const { fileUrlToPath } = await import('@/lib/workspace-path-transfer')
    const { readElectronLocalFile } = await import('@/lib/electron-local-file')
    const path = fileUrlToPath(descriptor.uri)
    if (!path) throw new Error(`Invalid file URI: ${descriptor.uri}`)
    const file = new File(
      descriptor.isDirectory ? [] : [await readElectronLocalFile(path)],
      descriptor.name,
      {
        type: descriptor.mimeType ?? '',
      }
    )
    transfer.items.add(file)
    const item = transfer.items[transfer.items.length - 1]
    if (item && descriptor.isDirectory) {
      Object.defineProperty(item, 'webkitGetAsEntry', {
        value: () => ({ isDirectory: true }),
      })
    }
  }
  transfer.setData('text/uri-list', descriptors.map(descriptor => descriptor.uri).join('\r\n'))
  const event =
    eventType === 'drop'
      ? new DragEvent('drop', { bubbles: true, cancelable: true, composed: true })
      : new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true })
  Object.defineProperty(event, eventType === 'drop' ? 'dataTransfer' : 'clipboardData', {
    value: transfer,
  })
  element.dispatchEvent(event)
  return descriptors.map(descriptor => descriptor.name).join(',')
}

async function executeDesktopControlCommand(command: DesktopControlCommand): Promise<string> {
  const getWindowFocusSnapshot = () =>
    invokeDesktopHost<Record<string, unknown>>('e2e.getWindowFocusSnapshot').then(snapshot =>
      JSON.stringify({
        ...snapshot,
        documentFocused: document.hasFocus(),
        tracker: getMainWindowFocusDiagnostics(),
      })
    )

  const verificationResult = await executeVerificationControlCommand(command, {
    elementEnabled: desktopControlElementEnabled,
  })
  if (verificationResult.handled) return verificationResult.value

  switch (command.action) {
    case 'getRoute':
      return stripAppBasePath(window.location.pathname)
    case 'getDocumentVisibility':
      return document.visibilityState
    case 'getNativeWindowState':
      return JSON.stringify(await invokeDesktopHost('window.getState'))
    case 'computerUsePanel':
      return JSON.stringify(
        await invokeDesktopHost('e2e.computerUsePanel', { action: command.value })
      )
    case 'getWindowBackgroundPolicy':
      return JSON.stringify(
        await invokeDesktopHost('e2e.getWindowBackgroundPolicy', {
          browserLabel: command.value || undefined,
        })
      )
    case 'setReducedMotion':
      await invokeDesktopHost('e2e.setReducedMotion', { preference: command.value })
      return ''
    case 'getStartupSplashSnapshot':
      return JSON.stringify(await invokeDesktopHost('e2e.getStartupSplashSnapshot'))
    case 'inspectStartupSplash':
      return JSON.stringify(await invokeDesktopHost('e2e.inspectStartupSplash'))
    case 'clickStartupSplash':
      await invokeDesktopHost('e2e.clickStartupSplash', { testId: command.value })
      return ''
    case 'setStartupLogPath':
      await invokeDesktopHost('e2e.setStartupLogPath', { path: command.value || null })
      return ''
    case 'getTraySnapshot':
      return JSON.stringify(await invokeDesktopHost('e2e.getTraySnapshot'))
    case 'getApplicationMenuSnapshot':
      return JSON.stringify(await invokeDesktopHost('e2e.getApplicationMenuSnapshot'))
    case 'openProcessExplorer':
      await invokeDesktopHost('developer.openProcessExplorer')
      return ''
    case 'getProcessExplorerWindowSnapshot':
      return JSON.stringify(await invokeDesktopHost('e2e.getProcessExplorerWindowSnapshot'))
    case 'setProcessExplorerWindowSize': {
      const request = JSON.parse(command.value ?? '{}') as {
        width?: number
        height?: number
      }
      await invokeDesktopHost('e2e.setProcessExplorerWindowSize', {
        width: request.width,
        height: request.height,
      })
      return ''
    }
    case 'closeProcessExplorerWindow':
      await invokeDesktopHost('e2e.closeProcessExplorerWindow')
      return ''
    case 'setProcessExplorerWindowHidden':
      await invokeDesktopHost('e2e.setProcessExplorerWindowHidden', {
        hidden: command.value === 'true',
      })
      return ''
    case 'spawnProcessExplorerFixture':
      return JSON.stringify(await invokeDesktopHost('e2e.spawnProcessExplorerFixture'))
    case 'stopProcessExplorerFixture':
      return JSON.stringify(await invokeDesktopHost('e2e.stopProcessExplorerFixture'))
    case 'activateApplicationMenu': {
      const request = JSON.parse(command.value ?? '{}') as { id?: string; windowLabel?: string }
      return JSON.stringify(
        await invokeDesktopHost('e2e.activateApplicationMenu', {
          id: request.id,
          windowLabel: request.windowLabel,
        })
      )
    }
    case 'activateTray':
      return JSON.stringify(
        await invokeDesktopHost('e2e.activateTray', {
          activation: JSON.parse(command.value ?? '{}'),
        })
      )
    case 'restoreMainWindow':
      await invokeDesktopHost('e2e.focusMainWindow')
      return ''
    case 'getComputedStyleValue': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const property = command.value?.trim()
      if (!property) throw new Error('getComputedStyleValue requires a CSS property')
      const pseudo = command.target
      if (pseudo !== undefined && pseudo !== '::before' && pseudo !== '::after')
        throw new Error('getComputedStyleValue target must be ::before or ::after')
      return getComputedStyle(element, pseudo).getPropertyValue(property).trim()
    }
    case 'capture':
      return captureDesktopControlScreenshot(command.selector)
    case 'capturePopoutWindow':
      return invokeDesktopHost<string>('e2e.capturePopoutWindow')
    case 'captureWorkspaceWindow':
      return invokeDesktopHost<string>('e2e.captureWorkspaceWindow')
    case 'captureEmbeddedBrowser':
      return captureEmbeddedBrowserWhenReady(command)
    case 'getEmbeddedBrowserPageState':
      return JSON.stringify(
        await invokeDesktopHost('browser.pageState', {
          label: command.value,
        })
      )
    case 'getEmbeddedBrowserDocumentState':
      return JSON.stringify(
        await evalEmbeddedBrowserJson<{
          href: string
          readyState: DocumentReadyState
          bodyText: string
        }>(
          `({
            href: window.location.href,
            readyState: document.readyState,
            bodyText: (document.body?.innerText ?? '').trim().slice(0, 4096)
          })`,
          command.value
        )
      )
    case 'setEmbeddedBrowserAgentControlPaused': {
      const input = JSON.parse(command.value ?? '{}') as {
        label?: string
        paused?: boolean
      }
      if (!input.label?.trim()) {
        throw new Error('setEmbeddedBrowserAgentControlPaused requires label')
      }
      await invokeDesktopHost('browser.setAgentControlPaused', {
        label: input.label,
        paused: input.paused ?? false,
      })
      return ''
    }
    case 'waitForDesktopHostEvents':
      return waitForDesktopHostEventDelivery(command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    case 'verifyEmbeddedBrowserDetachedInspector':
      return JSON.stringify(
        await invokeDesktopHost('e2e.verifyEmbeddedBrowserDetachedInspector', {
          label: command.value || undefined,
        })
      )
    case 'mountIsolatedSurfaceProbe': {
      isolatedSurfaceProbeWebview?.remove()
      const input = JSON.parse(command.value ?? '{}') as {
        path?: string
        partitionPrefix?: string
        identityParameter?: string
        modeParameter?: string
        modeValue?: string
        identity?: string
      }
      if (
        !input.path?.startsWith('/') ||
        !input.partitionPrefix ||
        !input.identityParameter ||
        !input.modeParameter ||
        !input.modeValue ||
        !input.identity
      ) {
        throw new Error('mountIsolatedSurfaceProbe requires a complete policy and identity')
      }
      const target = new URL(
        joinAppPath(getRuntimeConfig().appBasePath, input.path),
        window.location.origin
      )
      target.searchParams.set(input.identityParameter, input.identity)
      target.searchParams.set(input.modeParameter, input.modeValue)
      const view = document.createElement('webview') as IsolatedSurfaceProbeWebview
      view.setAttribute('partition', input.partitionPrefix + crypto.randomUUID())
      view.setAttribute('src', target.toString())
      view.style.cssText =
        'position:fixed;left:0;top:0;width:960px;height:640px;z-index:2147483000;background:#fff'
      document.body.appendChild(view)
      isolatedSurfaceProbeWebview = view
      return target.pathname + target.search
    }
    case 'inspectIsolatedSurfaceProbe': {
      const view = isolatedSurfaceProbeWebview
      if (!view?.isConnected) return JSON.stringify({ connected: false, label: null, href: null })
      try {
        const result = await view.executeJavaScript(
          [
            'JSON.stringify({',
            'connected:true,',
            'label:window.__WEWORK_RUNTIME_CONFIG__?.desktopWindowLabel??null,',
            'href:window.location.pathname+window.location.search,',
            "hasIsolatedRoute:Boolean(document.querySelector('[data-testid=isolated-surface-route]')),",
            "shellCount:document.querySelectorAll('.workspace-shell').length,",
            "tabAddCount:document.querySelectorAll('[data-testid=workspace-tab-add]').length,",
            "hasUnavailableRoute:Boolean(document.querySelector('[data-testid=workspace-route-unavailable]')),",
            "unavailableCode:document.querySelector('[data-testid=workspace-route-unavailable] code')?.textContent??null,",
            "unavailableText:document.querySelector('[data-testid=workspace-route-unavailable]')?.textContent??''",
            '})',
          ].join('')
        )
        return typeof result === 'string' ? result : JSON.stringify({ connected: false })
      } catch (error) {
        return JSON.stringify({ connected: true, label: null, href: null, error: String(error) })
      }
    }
    case 'driftIsolatedSurfaceProbe': {
      const view = isolatedSurfaceProbeWebview
      if (!view?.isConnected) throw new Error('Isolated surface probe webview is not mounted')
      const target = new URL(
        joinAppPath(getRuntimeConfig().appBasePath, normalizeAppPath(command.value || '/settings')),
        window.location.origin
      )
      const script = [
        '(() => {',
        "window.history.pushState({}, '', ",
        JSON.stringify(target.pathname + target.search),
        ');',
        "window.dispatchEvent(new PopStateEvent('popstate'));",
        'return window.location.pathname + window.location.search',
        '})()',
      ].join('')
      return String(await view.executeJavaScript(script))
    }
    case 'openIsolatedSurfaceProbeWithoutPin': {
      const view = isolatedSurfaceProbeWebview
      if (!view?.isConnected) throw new Error('Isolated surface probe webview is not mounted')
      const target = new URL(
        joinAppPath(getRuntimeConfig().appBasePath, normalizeAppPath(command.value || '/login')),
        window.location.origin
      )
      const script = [
        "window.sessionStorage.removeItem('wework.isolatedSurfacePinnedTarget');",
        'window.location.replace(',
        JSON.stringify(target.pathname + target.search),
        ');',
        "'navigating'",
      ].join('')
      try {
        await view.executeJavaScript(script)
      } catch {
        // Navigation can destroy the guest context before executeJavaScript resolves.
      }
      return ''
    }
    case 'unmountIsolatedSurfaceProbe':
      isolatedSurfaceProbeWebview?.remove()
      isolatedSurfaceProbeWebview = null
      return ''
    case 'triggerBlobDownload': {
      const input = JSON.parse(command.value ?? '{}') as { content?: string; filename?: string }
      if (!input.filename?.trim()) throw new Error('triggerBlobDownload requires filename')
      await saveBlobToDownloads(
        new Blob([input.content ?? ''], { type: 'application/octet-stream' }),
        input.filename
      )
      return ''
    }
    case 'closeMainWindowToTray':
      return ''
    case 'requestMainWindowClose':
      return ''
    case 'requestStartupSplashClose':
    case 'refreshFromApplicationMenu':
      return ''
    case 'reloadMainWindow': {
      if (command.value === 'capture') return captureDesktopControlScreenshot(command.selector)
      const storageInput = reloadMainWindowLocalStorageInput(command)
      if (storageInput) {
        window.localStorage.setItem(storageInput.key, storageInput.value)
      }
      await flushDesktopLocalStoragePersistence()
      return ''
    }
    case 'getTestIdOrder':
      return desktopControlTestIdOrder(command.selector)
    case 'reorderRuntimeProjectTasks':
      return JSON.stringify(
        await requestLocalExecutor(
          'runtime.sidebar.tasks.reorder',
          JSON.parse(command.value ?? '{}')
        )
      )
    case 'startBackgroundRequestProbe': {
      const { requestDshExecutor } = await import('@/api/dsh/executorTransport')
      backgroundRequestProbe.clear()
      backgroundRequestProbePending = []
      for (let index = 0; index < 4; index++) {
        backgroundRequestProbe.set(index, 'pending')
        backgroundRequestProbePending.push(
          requestDshExecutor('runtime.tasks.list', { backgroundProbe: index }).then(
            () => backgroundRequestProbe.set(index, 'done'),
            error => backgroundRequestProbe.set(index, String(error))
          )
        )
      }
      return ''
    }
    case 'runOversizedArchiveProbe': {
      const { DshExecutorTransportError, requestDshExecutor } =
        await import('@/api/dsh/executorTransport')
      try {
        await requestDshExecutor('runtime.tasks.archive', {
          taskId: 'e2e-oversized-archive',
          runtimeHandle: { messages: [{ content: 'x'.repeat(1024 * 1024) }] },
          cleanupWorktree: true,
        })
      } catch (error) {
        if (error instanceof DshExecutorTransportError) return error.code
        throw error
      }
      throw new Error('DSH accepted the oversized archive probe')
    }
    case 'emitFeedbackDiagnosticFixture': {
      const probeClient = createHttpClient({
        baseUrl: '/wework/api',
        redirectOnUnauthorized: false,
      })
      await probeClient
        .get('/e2e-feedback-diagnostics-probe?access_token=e2e-query-secret-999')
        .catch(() => null)
      console.error('E2E_CONTROLLED_RUNTIME_ERROR_MARKER token=e2e-console-secret-888')
      return 'ok'
    }
    case 'runDshHttpFailureProbe': {
      const probe = command.value
      const requestId = `e2e-http-${probe}`
      const abort = new AbortController()
      const options = {
        headers: { 'x-request-id': requestId },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
      }
      try {
        const rpcPaths = {
          electron: '/wework/electron-host/v1/invoke',
          terminal: '/wework/terminal/v1/rpc',
          plugins: '/wework/plugins/v1/rpc',
        }
        if (probe === 'electron' || probe === 'terminal' || probe === 'plugins') {
          const maxBytes = (probe === 'electron' ? 64 : 1) * 1024 * 1024
          const response = await fetch(rpcPaths[probe], {
            ...options,
            method: 'POST',
            body: new Uint8Array(maxBytes + 1),
          })
          return JSON.stringify({
            status: response.status,
            connection: response.headers.get('connection'),
            code: (await response.json()).error?.code,
          })
        }
        if (probe === 'sse') {
          const response = await fetch('/wework/executor/v1/events', options)
          return JSON.stringify({
            status: response.status,
            contentType: response.headers.get('content-type'),
            requestId: response.headers.get('x-request-id'),
          })
        }
        if (probe === 'proxy-before') {
          const response = await fetch('/wework/api/e2e-http-fault/before', options)
          return JSON.stringify({
            status: response.status,
            connection: response.headers.get('connection'),
            code: (await response.json()).code,
          })
        }
        if (probe === 'proxy-body') {
          const response = await fetch('/wework/api/e2e-http-fault/body', options)
          const reader = response.body?.getReader()
          if (!reader) throw new Error('The proxy did not return a readable response')
          const decoder = new TextDecoder()
          let first = ''
          while (first.length < 'partial'.length) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error('The upstream response ended before the fixture marker')
            first += decoder.decode(chunk.value, { stream: true })
          }
          const release = await fetch('/wework/api/e2e-http-fault/release', options)
          if (release.status !== 204) throw new Error('The upstream socket was not dropped')
          let readError = ''
          try {
            while (!(await reader.read()).done) continue
          } catch (error) {
            readError = error instanceof Error ? error.name : String(error)
          }
          return JSON.stringify({
            status: response.status,
            first,
            readError,
          })
        }
        throw new Error('Unknown DSH HTTP failure probe')
      } finally {
        abort.abort()
      }
    }
    case 'waitForBackgroundRequestProbe':
      await Promise.all(backgroundRequestProbePending)
      return JSON.stringify(Object.fromEntries(backgroundRequestProbe))
    case 'readBackgroundRequestProbe':
      return JSON.stringify({
        requests: Object.fromEntries(backgroundRequestProbe),
        locks: await navigator.locks.query(),
      })
    case 'armRuntimeTransportGate':
      armRuntimeTransportGate(JSON.parse(command.value ?? '{}'))
      return ''
    case 'readRuntimeTransportGate':
      return JSON.stringify(readRuntimeTransportGate(command.value ?? ''))
    case 'releaseRuntimeTransportGate':
      releaseRuntimeTransportGate(command.value ?? '')
      await waitForDesktopControlTick()
      return ''
    case 'resetRuntimeTransportGates':
      resetRuntimeTransportGates(JSON.parse(command.value || '[]'))
      return ''
    case 'getLocalRuntimeWork':
      return JSON.stringify(await requestLocalExecutor('runtime.tasks.list', {}))
    case 'readStandInTasksThroughColdDeviceRoute': {
      const taskIds = JSON.parse(command.value ?? '[]') as string[]
      const { createHybridWorkbenchServices } = await import('@/api/hybrid/hybridServices')
      const { describeDshExecutor } = await import('@/api/dsh/executorTransport')
      const { LOCAL_USER } = await import('@/api/local/localSession')
      const { device_id: deviceId } = await describeDshExecutor()
      const services = createHybridWorkbenchServices({
        apiBaseUrl: window.location.origin,
        socketBaseUrl: window.location.origin,
        socketPath: '/socket.io',
        getToken: () => '',
        user: LOCAL_USER,
      })
      const reader = services.standInApi
      if (!reader) throw new Error('Stand-in task reader is unavailable')
      return JSON.stringify(
        await Promise.all(taskIds.map(taskId => reader.readTask(deviceId, taskId)))
      )
    }
    case 'refreshRuntimeWork':
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: RUNTIME_WORK_CHANGED_EVENT,
          newValue: command.value ?? '{}',
        })
      )
      return ''
    case 'getLocalRuntimeTranscript':
      return JSON.stringify(
        await requestLocalExecutor('runtime.tasks.transcript', JSON.parse(command.value ?? '{}'))
      )
    case 'answerRuntimeUserInputDirectly': {
      const { taskId, requestUserInputResponse } = JSON.parse(command.value ?? '{}')
      if (
        typeof taskId !== 'string' ||
        !taskId.trim() ||
        !requestUserInputResponse ||
        typeof requestUserInputResponse !== 'object' ||
        Array.isArray(requestUserInputResponse)
      ) {
        throw new Error(
          'answerRuntimeUserInputDirectly requires taskId and requestUserInputResponse'
        )
      }
      return JSON.stringify(
        await requestLocalExecutor('runtime.tasks.send', { taskId, requestUserInputResponse })
      )
    }
    case 'cancelRuntimeTaskDirectly': {
      const address = JSON.parse(command.value ?? '{}') as RuntimeTaskAddress
      if (!address.deviceId || !address.taskId) {
        throw new Error('cancelRuntimeTaskDirectly requires deviceId and taskId')
      }
      return JSON.stringify(await requestLocalExecutor('runtime.tasks.cancel', { ...address }))
    }
    case 'restartLocalCodexAppServerIfIdle':
      return JSON.stringify(
        await resolveRuntimeProviderExtension('lifecycle').restartRuntime(requestLocalExecutor, {
          ifIdle: true,
        })
      )
    case 'startConnectorCatalogSync': {
      // The caller may hold the executor request while switching accounts.
      if (!notifyConnectorAuthorizationChanged()) throw new Error('Connector sync is inactive')
      return 'started'
    }
    case 'configureLocalExecutorConnectors': {
      const input = JSON.parse(command.value ?? '{}') as {
        apiBaseUrl: string
        connectorToken: string
        expiresAtMs: number
        syncRevision?: number
      }
      return JSON.stringify(
        await requestLocalExecutor('runtime.connectors.configure', {
          apiBaseUrl: input.apiBaseUrl,
          connectorToken: input.connectorToken,
          expiresAtMs: input.expiresAtMs,
          syncRevision: input.syncRevision ?? nextConnectorSyncRevision(),
        })
      )
    }
    case 'clearLocalExecutorConnectors':
      return JSON.stringify(
        await requestLocalExecutor('runtime.connectors.clear', {
          syncRevision: nextConnectorSyncRevision(),
        })
      )
    case 'setLocalRuntimeMaxConcurrentTasks':
      return JSON.stringify(
        await requestLocalExecutor('runtime.settings.update', {
          maxConcurrentTasks: Number(command.value),
        })
      )
    case 'dropNextRuntimeEvent': {
      const root = globalThis as typeof globalThis & {
        [E2E_DROPPED_RUNTIME_EVENTS_KEY]?: string[]
      }
      root[E2E_DROPPED_RUNTIME_EVENTS_KEY] ??= []
      root[E2E_DROPPED_RUNTIME_EVENTS_KEY].push(command.value ?? '')
      return ''
    }
    case 'getDroppedRuntimeEventCounts': {
      const root = globalThis as typeof globalThis & {
        [E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY]?: Record<string, number>
      }
      return JSON.stringify(root[E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY] ?? {})
    }
    case 'holdLocalExecutorRequests': {
      const { method, phase, maxHeldCount, connectorSlug } = JSON.parse(command.value ?? '{}') as {
        method?: string
        phase?: 'before-dispatch' | 'after-response'
        connectorSlug?: string
        maxHeldCount?: number
      }
      if (!method) throw new Error('holdLocalExecutorRequests requires a method')
      if (maxHeldCount !== undefined && (!Number.isSafeInteger(maxHeldCount) || maxHeldCount < 1)) {
        throw new Error('maxHeldCount must be a positive integer')
      }
      holdLocalExecutorRequestsForE2E(
        method,
        phase,
        maxHeldCount,
        connectorSlug
          ? params =>
              Array.isArray(params.apps) && params.apps.some(app => app.slug === connectorSlug)
          : undefined
      )
      return ''
    }
    case 'awaitLocalExecutorRequestHold':
      await awaitLocalExecutorRequestHoldForE2E()
      return JSON.stringify(getLocalExecutorRequestHoldSnapshotForE2E())
    case 'getLocalExecutorRequestHoldSnapshot':
      return JSON.stringify(getLocalExecutorRequestHoldSnapshotForE2E())
    case 'releaseLocalExecutorRequestHold':
      return String(releaseLocalExecutorRequestHoldForE2E())
    case 'failNextLocalExecutorRequest': {
      const { method, message } = JSON.parse(command.value ?? '{}') as {
        method?: string
        message?: string
      }
      if (!method) throw new Error('failNextLocalExecutorRequest requires a method')
      void failNextLocalExecutorRequestForE2E(
        method,
        message ?? 'Desktop E2E intentional local executor failure'
      )
      return ''
    }
    case 'clearRuntimeGoalDirectly':
      return JSON.stringify(
        await requestLocalExecutor('runtime.tasks.goal.clear', JSON.parse(command.value ?? '{}'))
      )
    case 'dispatchRuntimeEventLagged': {
      const root = globalThis as typeof globalThis & {
        [E2E_RUNTIME_EVENT_DISPATCHERS_KEY]?: Set<
          (event: { event: string; payload: Record<string, unknown> }) => void
        >
      }
      const dispatchers = root[E2E_RUNTIME_EVENT_DISPATCHERS_KEY]
      if (!dispatchers?.size) {
        throw new Error('No runtime event dispatcher is registered')
      }
      for (const dispatch of dispatchers) {
        dispatch({
          event: 'executor.event_lagged',
          payload: { skipped: 1 },
        })
      }
      await waitForDesktopControlTick()
      return ''
    }
    case 'waitForRuntimeCleanupEvents':
      return waitForRuntimeCleanupEvents(command)
    case 'startRuntimeCleanupRecorder':
      return startRuntimeCleanupRecorder(command)
    case 'dispatchLocalModelSettingsChanged':
      window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
      return ''
    case 'getHarnessAppLaunchDiagnostics':
      return JSON.stringify(captureHarnessAppLaunchDiagnostics(command.value ?? ''))
    case 'dispatchLocalModelSettingsChangedThenMacrotask':
      window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
      await waitForDesktopControlTick()
      return ''
    case 'failNextLocalCodexModelList': {
      const failedRequest = resolveRuntimeProviderExtension('lifecycle').failNextModelListForE2E(
        failNextLocalExecutorRequestForE2E,
        'Desktop E2E intentional local Codex catalog failure'
      )
      window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
      await failedRequest
      await waitForDesktopControlTick()
      return ''
    }
    case 'dispatchRuntimeLifecycleEvent':
      window.dispatchEvent(
        new CustomEvent('wework:e2e:runtime-task-lifecycle', {
          detail: JSON.parse(command.value ?? '{}'),
        })
      )
      if (command.key) {
        await waitForDesktopControlTick()
        return pressDesktopControlKey(command.target ?? command.selector, command.key)
      }
      return ''
    case 'getRuntimeLifecycleState': {
      let snapshot: unknown = null
      window.dispatchEvent(
        new CustomEvent('wework:e2e:runtime-task-lifecycle', {
          detail: {
            address: JSON.parse(command.value ?? '{}'),
            type: 'capture_snapshot',
            capture: (state: RuntimeTaskLifecycleSnapshot | null) => {
              snapshot = state
                ? {
                    key: state.key,
                    execution: state.execution,
                    turn: state.turn,
                    goalStatus: state.goalStatus,
                    unread: state.unread,
                    derived: state.derived,
                    task: summarizeRuntimeTaskExecution(state.task),
                  }
                : null
            },
          },
        })
      )
      return JSON.stringify(snapshot)
    }
    case 'activateRuntimeTaskCompletionNotification': {
      const address = JSON.parse(command.value ?? '{}') as RuntimeTaskAddress
      await invokeDesktopHost('e2e.activateNotification', {
        url: weworkTaskScheme(address),
      })
      return ''
    }
    case 'activateSystemNotification':
      await invokeDesktopHost('e2e.activateNotification', { url: command.value ?? '' })
      return ''
    case 'isWeworkSchemePending': {
      const pending = await invokeDesktopHost<Array<{ url: string }>>('navigation.pendingSchemes')
      return String(pending.some(request => request.url === command.value))
    }
    case 'openWeworkScheme':
      await invokeDesktopHost('shell.openExternal', { url: command.value ?? '' })
      return ''
    case 'getSystemNotifications':
      return JSON.stringify(
        (
          globalThis as typeof globalThis & {
            __WEWORK_E2E_SYSTEM_NOTIFICATIONS__?: {
              notifications: Array<{
                title: string
                body: string
                address?: RuntimeTaskAddress
                url?: string
              }>
            }
          }
        ).__WEWORK_E2E_SYSTEM_NOTIFICATIONS__?.notifications ?? []
      )
    case 'clearSystemNotifications': {
      const root = globalThis as typeof globalThis & {
        __WEWORK_E2E_SYSTEM_NOTIFICATIONS__?: {
          notifications: Array<{
            title: string
            body: string
            address?: RuntimeTaskAddress
            url?: string
          }>
        }
      }
      root.__WEWORK_E2E_SYSTEM_NOTIFICATIONS__ = { notifications: [] }
      return ''
    }
    case 'reconcileLegacyRuntimeAssistantSnapshot': {
      const payload = JSON.parse(command.value ?? '{}') as {
        address: RuntimeTaskAddress
        content: string
        itemId: string
      }
      const targetMessage = getRuntimeConversationMessagesForLogicalAddress(payload.address)
        .toReversed()
        .find(
          message =>
            message.role === 'assistant' &&
            (message.content === payload.content ||
              message.blocks?.some(
                block => block.type === 'text' && block.content === payload.content
              ))
        )
      const turnId = targetMessage?.turnId ?? targetMessage?.subtaskId
      if (!turnId) {
        throw new Error('Unable to find the runtime turn for the legacy assistant snapshot')
      }
      reconcileRuntimeConversationSnapshot(payload.address, [
        {
          id: turnId,
          items: [
            {
              id: payload.itemId,
              type: 'assistant_text',
              content: payload.content,
              createdAt: new Date().toISOString(),
            },
          ],
          status: 'done',
        },
      ])
      return turnId
    }
    case 'getRuntimeConversationMessages': {
      const address = JSON.parse(command.value ?? '{}') as RuntimeTaskAddress
      return JSON.stringify(getRuntimeConversationMessagesForLogicalAddress(address))
    }
    case 'openConversationExportFixture': {
      const input = JSON.parse(command.value ?? '{}') as {
        assetPath?: string
        fileSize?: number
        filename?: string
        imagePath?: string
        imageSize?: number
      }
      if (
        !input.assetPath ||
        !input.filename ||
        typeof input.fileSize !== 'number' ||
        !input.imagePath ||
        typeof input.imageSize !== 'number'
      ) {
        throw new Error(
          'openConversationExportFixture requires assetPath, filename, fileSize, imagePath, and imageSize'
        )
      }
      const snapshot: WeworkConversationSnapshot = {
        reference: {
          deviceId: 'desktop-e2e-device',
          taskId: 'conversation-export-fixture',
          workspacePath: '/conversation/workspace',
        },
        title: 'Conversation export fixture',
        complete: true,
        turns: [
          {
            id: 'turn-1',
            status: 'done',
            items: [
              {
                id: 'user-1',
                type: 'user_message',
                content: 'Export the attached evidence.',
                status: 'done',
                attachments: [
                  {
                    id: 1,
                    filename: input.filename,
                    fileSize: input.fileSize,
                    mimeType: 'text/plain',
                    localPath: input.assetPath,
                  },
                  {
                    id: 2,
                    filename: 'outside-workspace.png',
                    fileSize: input.imageSize,
                    mimeType: 'image/png',
                    localPath: input.imagePath,
                  },
                ],
              },
              {
                id: 'assistant-1',
                type: 'assistant_text',
                content: 'The evidence is attached.',
              },
            ],
          },
        ],
      }
      bindDshConversationController({
        getTranscript: async () => snapshot,
        readAssetChunk: async (_reference, request) =>
          readConversationAssetChunk(snapshot, request, chunkRequest =>
            invokeDesktopHost<WeworkConversationAssetChunk>(
              'filesystem.readFileChunk',
              chunkRequest
            )
          ),
      })
      window.dispatchEvent(
        new CustomEvent('wework:conversation-export:open', {
          detail: snapshot.reference,
        })
      )
      await waitForDesktopControlTick()
      return ''
    }
    case 'invokeDshPluginBackend': {
      const input = JSON.parse(command.value ?? '{}') as {
        method?: string
        params?: Record<string, unknown>
        plugin?: string
      }
      if (!input.plugin || !input.method) {
        throw new Error('invokeDshPluginBackend requires plugin and method')
      }
      const host = window.__WEWORK_DSH_EXTENSIONS__
      if (!host?.backend) throw new Error('The DSH plugin backend transport is unavailable')
      const result = await host.backend
        .scope(input.plugin)
        .request(input.method, input.params ?? {})
      return JSON.stringify(result ?? null)
    }
    case 'storeLocalProxyUrl': {
      const config = saveLocalProxyUrl(command.value?.trim() ?? '')
      await flushDesktopLocalStoragePersistence()
      return JSON.stringify(config)
    }
    case 'setCloudSessionToken': {
      setDesktopE2ECloudSessionToken(command.value ?? '')
      const connection = await seedDesktopE2ECloudConnection(getDesktopE2ERuntimeConfig())
      if (!connection) throw new Error('Cloud session switching requires a backend URL')
      window.dispatchEvent(new Event(DESKTOP_E2E_CLOUD_SESSION_CHANGED_EVENT))
      return ''
    }
    case 'getNativeModelFixtureConfigs':
      return JSON.stringify(readNativeModelFixtures())
    case 'setNativeModelFixtureConfigs':
      await writeNativeModelFixtures(JSON.parse(command.value ?? '[]'))
      return ''
    case 'getLocalStorageItem':
      return localStorage.getItem(command.value ?? '') ?? ''
    case 'setLocalStorageItem': {
      const input = JSON.parse(command.value ?? '{}') as { key?: string; value?: string }
      if (!input.key) throw new Error('setLocalStorageItem requires a key')
      localStorage.setItem(input.key, input.value ?? '')
      return localStorage.getItem(input.key) ?? ''
    }
    case 'removeLocalStorageItem':
      localStorage.removeItem(command.value ?? '')
      return ''
    case 'getWebLocksSnapshot':
      return JSON.stringify(await navigator.locks.query())
    case 'getLocationOrigin':
      return window.location.origin
    case 'restartCoreDsh':
      await flushDesktopLocalStoragePersistence()
      return ''
    case 'setEmbeddedBrowserLocalStorageItem':
      return (await setEmbeddedBrowserLocalStorageItem(command)) ?? ''
    case 'getEmbeddedBrowserLocalStorageItem':
      return (await getEmbeddedBrowserLocalStorageItem(command)) ?? ''
    case 'setEmbeddedBrowserWindowValue':
      return (await setEmbeddedBrowserWindowValue(command)) ?? ''
    case 'getEmbeddedBrowserWindowValue':
      return (await getEmbeddedBrowserWindowValue(command)) ?? ''
    case 'setLocalProxyUrl': {
      const proxyUrl = command.value?.trim() ?? ''
      const config = saveLocalProxyUrl(proxyUrl)
      await resolveRuntimeProviderExtension('lifecycle').updateRuntimeConfig(requestLocalExecutor, {
        proxyUrl: proxyUrl || null,
      })
      return JSON.stringify(config)
    }
    case 'setLocalHarnessExecutablePaths': {
      const executablePaths = JSON.parse(command.value ?? '{}') as Partial<
        Record<LocalHarnessId, string>
      >
      const preferences = await getAppPreferences()
      const updated = await updateAppPreferences({
        localHarnesses: preferences.localHarnesses.map(preference => ({
          ...preference,
          executablePath: executablePaths[preference.id]?.trim() || null,
        })),
      })
      return JSON.stringify(updated.localHarnesses)
    }
    case 'getAppPreferences':
      return JSON.stringify(await getAppPreferences())
    case 'setTelemetryConsent': {
      const { enabled, expectedRevision } = JSON.parse(command.value ?? '{}') as {
        enabled: boolean
        expectedRevision: number
      }
      return JSON.stringify(await saveTelemetryConsent(enabled, expectedRevision))
    }
    case 'setAppPreferences': {
      const patch = JSON.parse(command.value ?? '{}') as AppPreferencesPatch
      const preferences = await updateAppPreferences(patch)
      return JSON.stringify(preferences)
    }
    case 'toggleSidebar': {
      const event = new Event('wework:desktop-sidebar-toggle-request', { cancelable: true })
      window.dispatchEvent(event)
      if (!event.defaultPrevented) {
        throw new Error('No desktop sidebar handled the toggle request')
      }
      return ''
    }
    case 'performanceSnapshot': {
      const { collectMemory = true } = JSON.parse(command.value ?? '{}') as {
        collectMemory?: boolean
      }
      const debugSnapshot = getWorkbenchDebugSnapshot()
      const currentRuntimeTask = debugSnapshot.workbench?.currentRuntimeTask
      const runtimeMessages = currentRuntimeTask
        ? getRuntimeConversationMessagesForLogicalAddress({
            deviceId: currentRuntimeTask.deviceId,
            taskId: currentRuntimeTask.taskId,
            threadId: currentRuntimeTask.threadId,
            workspacePath: currentRuntimeTask.workspacePath,
          })
        : []
      const activeAssistantMessage = runtimeMessages.findLast(
        message => message.role === 'assistant'
      )
      const narrativeBlocks =
        activeAssistantMessage?.blocks?.filter(
          block => block.type === 'thinking' || block.type === 'text' || block.type === 'plan'
        ) ?? []
      const assistantContentElements = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="assistant-message-content"]')
      )
      const [processMemory, rendererHeap] = await Promise.all([
        collectMemory && navigator.platform.toLowerCase().includes('mac')
          ? invokeDesktopHost('e2e.getProcessSnapshot')
          : null,
        collectMemory ? invokeDesktopHost('e2e.getRendererHeapUsage') : null,
      ])
      return JSON.stringify({
        timestamp: Date.now(),
        domNodeCount: document.getElementsByTagName('*').length,
        assistantDom: {
          contentElementCount: assistantContentElements.length,
          textChars: assistantContentElements.reduce(
            (total, element) => total + (element.textContent?.length ?? 0),
            0
          ),
          markdownChunkCount: document.querySelectorAll('[data-markdown-window-chunk]').length,
          markdownChunks: Array.from(
            document.querySelectorAll<HTMLElement>('[data-markdown-window-chunk]')
          ).map(element => ({
            descendantCount: element.getElementsByTagName('*').length,
            placeholder: element.hasAttribute('data-markdown-window-placeholder'),
            top: element.getBoundingClientRect().top,
            height: element.getBoundingClientRect().height,
          })),
        },
        activeRuntimeAssistant: activeAssistantMessage
          ? {
              contentChars: activeAssistantMessage.content.length,
              contentOriginalChars: activeAssistantMessage.contentOriginalChars ?? null,
              contentTruncated: activeAssistantMessage.contentTruncated === true,
              displayItemCount: activeAssistantMessage.runtimeDisplayItems?.length ?? 0,
              displayItems: activeAssistantMessage.runtimeDisplayItems?.map(item => ({
                id: item.id,
                type: item.type,
                contentChars: item.type === 'assistant_text' ? item.content.length : 0,
              })),
              maxNarrativeBlockChars: Math.max(
                0,
                ...narrativeBlocks.map(block => block.content.length)
              ),
              truncatedNarrativeBlockCount: narrativeBlocks.filter(
                block => block.contentTruncated === true
              ).length,
            }
          : null,
        runtimeAssistantDisplayItemCount: runtimeMessages
          .filter(message => message.role === 'assistant')
          .reduce((count, message) => count + (message.runtimeDisplayItems?.length ?? 0), 0),
        runtimeConversationCache: getRuntimeConversationCacheStats(),
        processMemory,
        rendererHeap,
      })
    }
    case 'focusMainWindow':
      await invokeDesktopHost('e2e.focusMainWindow')
      return ''
    case 'blurMainWindow':
      await invokeDesktopHost('e2e.blurMainWindow')
      return ''
    case 'minimizeMainWindow':
      await invokeDesktopHost('window.minimize')
      return ''
    case 'getWorkbenchWindowActivity':
      return String(await window.weworkElectronLifecycle?.getWorkbenchActivity?.())
    case 'pressWindowKey':
      await invokeDesktopHost('e2e.pressKey', {
        windowLabel: getDesktopWindowLabel(),
        browserLabel: command.value,
        key: command.key,
        phase: 'press',
      })
      return ''
    case 'setStartupSplashSize': {
      const nextSize = JSON.parse(command.value ?? '{}') as { width?: number; height?: number }
      if (
        !Number.isFinite(nextSize.width) ||
        !Number.isFinite(nextSize.height) ||
        Number(nextSize.width) <= 0 ||
        Number(nextSize.height) <= 0
      ) {
        throw new Error('setStartupSplashSize requires positive width and height')
      }
      return JSON.stringify(
        await invokeDesktopHost('e2e.setStartupSplashSize', {
          width: Number(nextSize.width),
          height: Number(nextSize.height),
        })
      )
    }
    case 'setMainWindowSize': {
      const nextSize = JSON.parse(command.value ?? '{}') as {
        width?: number
        height?: number
        maximized?: boolean
      }
      if (
        !Number.isFinite(nextSize.width) ||
        !Number.isFinite(nextSize.height) ||
        Number(nextSize.width) <= 0 ||
        Number(nextSize.height) <= 0
      ) {
        throw new Error('setMainWindowSize requires positive width and height')
      }
      if (nextSize.maximized !== undefined && typeof nextSize.maximized !== 'boolean') {
        throw new Error('setMainWindowSize maximized must be a boolean')
      }
      return JSON.stringify(
        await invokeDesktopHost('e2e.setMainWindowSize', {
          width: Number(nextSize.width),
          height: Number(nextSize.height),
          maximized: nextSize.maximized ?? false,
        })
      )
    }
    case 'getWindowFocusSnapshot':
      return getWindowFocusSnapshot()
    case 'getDesktopRuntimeDiagnostics':
      return JSON.stringify(await invokeDesktopHost('e2e.getRuntimeDiagnostics'))
    case 'getOwnedProcessSnapshot':
      return JSON.stringify(
        await invokeDesktopHost(
          'diagnostics.processSnapshot',
          JSON.parse(command.value?.trim() || '{}')
        )
      )
    case 'showSystemDragPanel': {
      await invokeDesktopHost<void>('systemDrag.showPanel')
      return ''
    }
    case 'getSystemDragPanelVisibility':
      return String(await invokeDesktopHost<boolean>('systemDrag.panelVisible'))
    case 'completeSystemDragDrop':
      await invokeDesktopHost('systemDrag.complete', {
        payload: JSON.parse(command.value ?? '{}'),
      })
      await new Promise(resolve => window.setTimeout(resolve, 250))
      return getWindowFocusSnapshot()
    case 'dismissPopoutWindow':
      await invokeDesktopHost('window.dismissPopout')
      return ''
    case 'showPopoutWindow':
      await invokeDesktopHost('window.showPopout')
      return ''
    case 'setPopoutWindowMode':
      await invokeDesktopHost('window.setPopoutMode', { mode: command.value })
      return getWindowFocusSnapshot()
    case 'drag':
      return dragDesktopControlElement(command)
    case 'dragBy':
      return dragDesktopControlElementBy(command)
    case 'dragDataTransfer':
      return dragDesktopControlDataTransfer(command)
    case 'dragDataTransferStart':
      return startDesktopControlDataTransfer(command)
    case 'dragDataTransferEnd':
      return endDesktopControlDataTransfer(command)
    case 'dragDataTransferOver':
      return hoverDesktopControlDataTransfer(command)
    case 'contextMenu':
      return contextMenuDesktopControlElement(command.selector)
    case 'doubleClick':
      return doubleClickDesktopControlElement(command.selector)
    case 'dragStart':
      return startDesktopControlDrag(command)
    case 'dragEnd':
      return endDesktopControlDrag(command)
    case 'dropFile':
      return dropDesktopControlFile(command)
    case 'selectFile':
      return selectDesktopControlFile(findDesktopControlElements(command.selector)[0], command)
    case 'dropPaths':
      return dispatchDesktopControlPaths(command, 'drop')
    case 'pasteFile':
      return pasteDesktopControlFile(command)
    case 'pastePaths':
      return dispatchDesktopControlPaths(command, 'paste')
    case 'pasteText':
      return pasteDesktopControlText(command)
    case 'waitFor':
      return waitForDesktopControlElement(command)
    case 'getText':
      return desktopControlElementText(command.selector, command.visible)
    case 'getTerminalText':
      return getDesktopControlTerminalText(command.selector)
    case 'getElementCount':
      return String(
        command.visible
          ? findDesktopControlElements(command.selector).filter(desktopControlElementVisible).length
          : findDesktopControlElements(command.selector).length
      )
    case 'sampleElementPresence': {
      const durationMs = Number(command.value)
      return sampleDesktopControlPresence(command.selector, durationMs)
    }
    case 'getElementMetrics': {
      if (!command.value?.startsWith('{'))
        return desktopControlElementMetrics(command.selector, command.value === 'includeText')
      const options = JSON.parse(command.value) as {
        includeText?: boolean
        attributeNames?: string[]
        waitForMatch?: boolean
        includeSelection?: boolean
        clickSelector?: string
      }
      if (
        options.attributeNames !== undefined &&
        (!Array.isArray(options.attributeNames) ||
          options.attributeNames.some(name => typeof name !== 'string' || !name.trim()))
      )
        throw new Error('getElementMetrics attributeNames must contain explicit attribute names')
      const snapshot = () =>
        desktopControlElementMetrics(
          command.selector,
          options.includeText === true,
          options.attributeNames ?? [],
          options.includeSelection === true
        )
      if (options.clickSelector) {
        const trigger = findDesktopControlElements(options.clickSelector)[0]
        if (!trigger || !desktopControlElementEnabled(trigger)) {
          throw new Error(`Unable to activate "${options.clickSelector}" before measuring`)
        }
        const observation = waitForDesktopControlElement(command, snapshot)
        trigger.click()
        return observation
      }
      return options.waitForMatch === true
        ? waitForDesktopControlElement(command, snapshot)
        : snapshot()
    }
    case 'decodeImage': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      return JSON.stringify(await decodeDesktopControlImage(element))
    }
    case 'getConversationSearchHighlightMetrics': {
      const containers = findDesktopControlElements(command.selector)
        .map(element => ({ element, ...readConversationSearchContent(element) }))
        .filter(({ text }) => text.trim() === command.text?.trim())
      const query =
        document.querySelector<HTMLInputElement>('[data-testid="conversation-find-input"]')
          ?.value ?? ''
      const highlights = CSS.highlights as unknown as Iterable<[string, Iterable<Range>]>
      const ranges = Array.from(highlights)
        .filter(([name]) => /^conversation-search-.+-active$/.test(name))
        .flatMap(([, highlight]) => Array.from(highlight))
        .flatMap(range => {
          const container = containers.find(
            ({ element }) =>
              element.contains(range.startContainer) && element.contains(range.endContainer)
          )
          if (range.collapsed || !container) return []
          const boundaryOffset = (node: Node, offset: number) => {
            for (const entry of container.nodes) {
              if (entry.node === node) return entry.start + offset
              const sourceRange = document.createRange()
              sourceRange.selectNodeContents(entry.node)
              if (sourceRange.comparePoint(node, offset) <= 0) return entry.start
            }
            return container.text.length
          }
          const start = boundaryOffset(range.startContainer, range.startOffset)
          const end = boundaryOffset(range.endContainer, range.endOffset)
          const occurrence = matchConversationText(container.text, query).findIndex(
            match => match.start === start && match.end === end
          )
          if (occurrence < 0) return []
          const { top, bottom, left, right, width, height } = range.getBoundingClientRect()
          return [{ text: range.toString(), occurrence, top, bottom, left, right, width, height }]
        })
      return JSON.stringify({ query, ranges })
    }
    case 'startTestIdPresenceObserver': {
      const testIds = JSON.parse(command.value ?? '[]') as unknown
      if (
        !Array.isArray(testIds) ||
        testIds.length === 0 ||
        testIds.some(id => typeof id !== 'string' || !id.trim())
      ) {
        throw new Error('startTestIdPresenceObserver requires a non-empty JSON array of testIds')
      }
      const root = findDesktopControlElements(command.selector)[0]
      if (!root) throw new Error(`Unable to find selector "${command.selector}"`)
      activeTestIdPresenceObserver?.stop()
      const watched = new Set(testIds)
      const watchedSelector = testIds.map(id => `[data-testid=${JSON.stringify(id)}]`).join(',')
      const matched = new Set<string>()
      let mutationsObserved = 0
      const inspectNode = (node: Node) => {
        if (!(node instanceof HTMLElement)) return
        const id = node.dataset.testid
        if (id && watched.has(id)) matched.add(id)
        if (node.childElementCount === 0) return
        for (const candidate of node.querySelectorAll<HTMLElement>(watchedSelector)) {
          const candidateId = candidate.dataset.testid
          if (candidateId) matched.add(candidateId)
        }
      }
      const processMutations = (records: MutationRecord[]) => {
        for (const record of records) {
          mutationsObserved += 1
          if (record.type === 'attributes') {
            if (record.target instanceof HTMLElement) {
              const id = record.target.dataset.testid
              if (id && watched.has(id)) matched.add(id)
            }
            continue
          }
          for (const added of record.addedNodes) inspectNode(added)
        }
      }
      inspectNode(root)
      const observer = new MutationObserver(processMutations)
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-testid'],
      })
      activeTestIdPresenceObserver = {
        stop: () => {
          processMutations(observer.takeRecords())
          observer.disconnect()
          return {
            matchedTestIds: [...matched],
            mutationsObserved,
            connected: root.isConnected,
          }
        },
      }
      return ''
    }
    case 'stopTestIdPresenceObserver': {
      const active = activeTestIdPresenceObserver
      if (!active) throw new Error('TestId presence observer has not started')
      activeTestIdPresenceObserver = null
      return JSON.stringify(active.stop())
    }
    case 'startElementMetricsSampling': {
      const durationMs = Number(command.value)
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new Error('startElementMetricsSampling requires a finite positive durationMs')
      }
      const initialElements = findDesktopControlElements(command.selector)
      const initialElement = command.visible
        ? initialElements.find(desktopControlElementVisible)
        : initialElements[0]
      if (!initialElement) throw new Error(`Unable to find selector "${command.selector}"`)
      activeElementMetricsSample?.stop()
      let animationFrame = 0
      const sampleElements = command.target
        ? createElementFrameSampler(initialElement, command.target)
        : undefined
      const sample: ElementMetricsSample = {
        done: false,
        frames: [],
        stop: () => {},
      }
      const finish = () => {
        if (sample.done) return
        sample.done = true
        if (animationFrame) window.cancelAnimationFrame(animationFrame)
      }
      const captureFrame = (time: number) => {
        sample.startedAt ??= time
        const element = initialElement
        const rect = element?.getBoundingClientRect()
        const testIds = element
          ? [element, ...element.querySelectorAll<HTMLElement>('[data-testid]')]
              .map(candidate => candidate.dataset.testid)
              .filter((testId): testId is string => Boolean(testId))
          : []
        sample.frames.push({
          elements: sampleElements?.(),
          clientHeight: element?.clientHeight ?? 0,
          clientWidth: element?.clientWidth ?? 0,
          scrollHeight: element?.scrollHeight ?? 0,
          scrollTop: element?.scrollTop ?? 0,
          connected: element?.isConnected ?? false,
          height: rect?.height ?? 0,
          label: element?.dataset.weworkBrowserWebview ?? null,
          left: rect?.left ?? 0,
          testIds,
          time: time - sample.startedAt,
          top: rect?.top ?? 0,
          visibility: element ? window.getComputedStyle(element).visibility : '',
          width: rect?.width ?? 0,
        })
        if (time - sample.startedAt >= durationMs) {
          finish()
          return
        }
        animationFrame = window.requestAnimationFrame(captureFrame)
      }
      sample.stop = finish
      activeElementMetricsSample = sample
      // Use the rAF clock for every sample, including the baseline. Its timestamp
      // can precede performance.now() when a callback runs in the current frame.
      await new Promise<void>(resolve => {
        animationFrame = window.requestAnimationFrame(time => {
          captureFrame(time)
          resolve()
        })
      })
      return ''
    }
    case 'stopElementMetricsSampling':
    case 'getElementMetricsSample': {
      const sample = activeElementMetricsSample
      if (!sample) throw new Error('Element metrics sampling has not started')
      if (command.action === 'getElementMetricsSample' && command.value === 'recentFrames') {
        return JSON.stringify({ done: sample.done, frames: sample.frames.slice(-3) })
      }
      if (command.action === 'getElementMetricsSample' && command.value === 'recentWidths') {
        return JSON.stringify({
          done: sample.done,
          initialWidth: sample.frames[0]?.clientWidth ?? 0,
          recentWidths: sample.frames.slice(-2).map(frame => frame.clientWidth),
        })
      }
      if (command.action === 'getElementMetricsSample' && command.value === 'motionProgress') {
        return JSON.stringify({
          done: sample.done,
          first: sample.frames[0]?.elements,
          last: sample.frames.at(-1)?.elements,
        })
      }
      const stopping = command.action === 'stopElementMetricsSampling'
      const expired = sample.done
      if (stopping) sample.stop()
      return JSON.stringify({
        done: sample.done,
        frames: sample.frames,
        startedAt: sample.startedAt,
        ...(stopping ? { expired } : {}),
      })
    }
    case 'startScrollStabilitySampling': {
      const options = JSON.parse(command.value ?? '{}') as {
        anchorText?: string
        durationMs?: number
        scrollerSelector?: string
      }
      const durationMs = options.durationMs ?? 1_000
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new Error('sampleScrollStability requires a finite positive durationMs')
      }
      const scrollerSelector = options.scrollerSelector?.trim()
      if (!scrollerSelector) {
        throw new Error('sampleScrollStability requires scrollerSelector')
      }
      if (!findDesktopControlElements(scrollerSelector).length)
        throw new Error(`Unable to find selector "${scrollerSelector}"`)
      activeScrollStabilitySample?.stop()
      activeScrollStabilitySample = startScrollStabilitySampler(
        () => {
          const anchors = findDesktopControlElements(command.selector)
          return options.anchorText
            ? anchors.find(candidate => candidate.textContent?.includes(options.anchorText ?? ''))
            : anchors[0]
        },
        () => findDesktopControlElements(scrollerSelector),
        durationMs
      )
      return ''
    }
    case 'stopScrollStabilitySampling':
    case 'getScrollStabilitySample': {
      const sample = activeScrollStabilitySample
      if (!sample) throw new Error('Scroll stability sampling has not started')
      if (command.action === 'stopScrollStabilitySampling') sample.stop()
      return JSON.stringify({
        done: sample.done,
        frames: sample.frames,
        missingFrames: sample.missingFrames,
        scrollEvents: sample.scrollEvents,
      })
    }
    case 'getAttribute': {
      const elements = findDesktopControlElements(command.selector)
      const candidates = command.visible ? elements.filter(desktopControlElementVisible) : elements
      const element = command.text
        ? candidates.find(candidate => candidate.textContent?.includes(command.text ?? ''))
        : candidates[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const attribute = command.value?.trim()
      if (!attribute) throw new Error('getAttribute requires an attribute name')
      return element.getAttribute(attribute) ?? ''
    }
    case 'getStyle': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const property = command.value?.trim()
      if (!property) throw new Error('getStyle requires a CSS property name')
      return window.getComputedStyle(element).getPropertyValue(property)
    }
    case 'getInlineStyle': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const property = command.value?.trim()
      if (!property) throw new Error('getInlineStyle requires a CSS property name')
      return element.style.getPropertyValue(property)
    }
    case 'getValueWhenReady':
      // Read in the matching turn, before React can replace the detail between IPC calls.
      return waitForDesktopControlElement(command, desktopControlElementValue)
    case 'getValue': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      return desktopControlElementValue(element)
    }
    case 'getSelectionOffset': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const selection = window.getSelection()
      if (!selection?.anchorNode || !element.contains(selection.anchorNode)) return '-1'
      const range = document.createRange()
      range.selectNodeContents(element)
      range.setEnd(selection.anchorNode, selection.anchorOffset)
      return String(range.toString().length)
    }
    case 'snapshot':
      return desktopControlSnapshot(command.selector)
    case 'getClipboardText':
      return invokeDesktopHost<string>('e2e.getClipboardText')
    case 'checkForAppUpdate':
      return JSON.stringify(await checkForWeworkUpdate('stable'))
    case 'getAppUpdateProgress':
      return JSON.stringify(await invokeDesktopHost('appUpdate.downloadProgress'))
    case 'getInstalledAppVersion':
      return JSON.stringify(await invokeDesktopHost('app.getVersion'))
    case 'quitApp':
      await invokeDesktopHost('app.quit')
      return 'quitting'
    // Starts the host download without following it to completion, so a
    // scenario can observe that accepting the download does not wait for the
    // whole transfer. downloadPendingAppUpdate remains the end-to-end command.
    case 'startAppUpdateDownload':
      await invokeDesktopHost<void>('appUpdate.download', { channel: 'stable' })
      return 'started'
    case 'downloadPendingAppUpdate':
      await downloadPendingWeworkUpdate()
      return 'downloaded'
    case 'scrollIntoView': {
      const scroll = (element: HTMLElement) => {
        element.scrollIntoView({ block: 'center', inline: 'nearest' })
        element.dispatchEvent(new Event('scroll', { bubbles: true }))
        return element.textContent?.trim() ?? ''
      }
      if (command.visible) {
        return waitForDesktopControlElement(
          command,
          scroll,
          desktopControlElementEnabled,
          desktopControlElementRendered
        )
      }
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      return scroll(element)
    }
    case 'wheel': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      return dispatchDesktopControlWheel(element, command.value ?? '{}')
    }
    case 'expandProcessingSummaries':
      return expandDesktopProcessingSummaries()
    case 'scrollIntoViewAsUser': {
      startConversationDiagnosticCapture()
      const options: { beforeScrollMetrics?: string } = command.value?.startsWith('{')
        ? JSON.parse(command.value)
        : {}
      const matchesText = (element: HTMLElement) =>
        !command.text || element.textContent?.includes(command.text) === true
      const scroll = (element: HTMLElement) => {
        const result = options.beforeScrollMetrics
          ? desktopControlElementMetrics(options.beforeScrollMetrics)
          : (element.textContent?.trim() ?? '')
        element.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            composed: true,
            deltaY: -120,
          })
        )
        element.scrollIntoView({
          block: command.value === 'start' || command.value === 'end' ? command.value : 'center',
          inline: 'nearest',
        })
        return result
      }
      if (command.visible) {
        return waitForDesktopControlElement(
          command,
          scroll,
          desktopControlElementEnabled,
          element => matchesText(element) && desktopControlElementRendered(element)
        )
      }
      const element = findDesktopControlElements(command.selector).find(matchesText)
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      return scroll(element)
    }
    case 'scrollToBottomAsUser': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      element.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          deltaY: 120,
        })
      )
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight)
      element.dispatchEvent(new Event('scroll', { bubbles: true }))
      return String(element.scrollTop)
    }
    case 'scrollFromBottomAsUser': {
      const scroller = findDesktopControlElements(command.selector)[0]
      if (!scroller) throw new Error(`Unable to find selector "${command.selector}"`)
      const distance = Number(command.value)
      if (!Number.isFinite(distance) || distance < 0) {
        throw new Error('scrollFromBottomAsUser requires a non-negative distance')
      }

      scroller.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          deltaY: -Math.max(120, distance),
        })
      )
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      scroller.scrollTop = Math.max(0, maxScrollTop - distance)
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      return String(scroller.scrollTop)
    }
    case 'scrollToRatioAsUser': {
      const scroller = findDesktopControlElements(command.selector)[0]
      if (!scroller) throw new Error(`Unable to find selector "${command.selector}"`)
      const ratio = Number(command.value)
      if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
        throw new Error('scrollToRatioAsUser requires a value between 0 and 1')
      }

      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const nextContentScrollTop = maxScrollTop * ratio
      const currentContentScrollTop = scroller.scrollTop
      scroller.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          deltaY: nextContentScrollTop < currentContentScrollTop ? -120 : 120,
        })
      )
      scroller.scrollTop = nextContentScrollTop
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      return String(scroller.scrollTop)
    }
    case 'sampleRapidScrollContent': {
      const scroller = findDesktopControlElements(command.selector)[0]
      if (!scroller) throw new Error(`Unable to find selector "${command.selector}"`)
      const options = JSON.parse(command.value ?? '{}') as {
        contentSelector?: string
        ratios?: number[]
      }
      const contentSelector = options.contentSelector?.trim()
      if (!contentSelector) {
        throw new Error('sampleRapidScrollContent requires contentSelector')
      }
      const ratios = options.ratios ?? []
      if (
        ratios.length === 0 ||
        ratios.some(ratio => !Number.isFinite(ratio) || ratio < 0 || ratio > 1)
      ) {
        throw new Error('sampleRapidScrollContent requires ratios between 0 and 1')
      }

      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const viewport = scroller.getBoundingClientRect()
      const samples = ratios.map(ratio => {
        const nextContentScrollTop = maxScrollTop * ratio
        const currentContentScrollTop = scroller.scrollTop
        scroller.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            composed: true,
            deltaY: nextContentScrollTop < currentContentScrollTop ? -120 : 120,
          })
        )
        scroller.scrollTop = nextContentScrollTop
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))

        const hasVisibleContent = Array.from(
          scroller.querySelectorAll<HTMLElement>(contentSelector)
        ).some(element => {
          if (!element.textContent?.trim()) return false
          const bounds = element.getBoundingClientRect()
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom
        })
        return { hasVisibleContent, ratio, scrollTop: scroller.scrollTop }
      })
      return JSON.stringify(samples)
    }
    case 'sampleRapidMarkdownWindowing':
      return sampleRapidMarkdownWindowing(command)
    case 'click': {
      const elements = findDesktopControlElementsWithin(command.selector, command.target)
      const element = command.visible ? elements.find(desktopControlElementVisible) : elements[0]
      if (!element)
        throw new Error(
          `Unable to find selector "${command.selector}"${
            command.target ? ` within "${command.target}"` : ''
          }`
        )
      if (!desktopControlElementEnabled(element)) {
        throw new Error(`Selector "${command.selector}" is disabled`)
      }
      const startedAt = Date.now()
      logRuntimeTaskCreateStage(
        'desktop-control-click-started',
        { commandId: command.id, selector: command.selector },
        'debug'
      )
      if (command.clickModifier) {
        element.dispatchEvent(
          new MouseEvent('click', {
            ...desktopControlEventOptions(element),
            metaKey: command.clickModifier === 'Meta',
            ctrlKey: command.clickModifier === 'Control',
          })
        )
      } else element.click()
      logRuntimeTaskCreateStage(
        'desktop-control-click-dispatched',
        { commandId: command.id, elapsedMs: Date.now() - startedAt },
        'debug'
      )
      return element.textContent?.trim() ?? ''
    }
    case 'clickThenMacrotask': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      if (!desktopControlElementEnabled(element)) {
        throw new Error(`Selector "${command.selector}" is disabled`)
      }
      const targetSelector = command.target?.trim()
      if (!targetSelector) throw new Error('clickThenMacrotask requires target')

      const previous = document.activeViewTransition
      element.click()
      // A View Transition defers the DOM update until after the old frame is captured.
      // Probe the next task after that update, without waiting for animation or data.
      const transition = document.activeViewTransition
      if (transition && transition !== previous) await transition.updateCallbackDone
      // Sidebar slides defer selection without a View Transition. Synchronize only
      // with the selected tab, never with the target or the end of the animation.
      if (element.matches('.workspace-view-tab')) {
        await waitForDesktopControlElement({
          ...command,
          selector: command.selector + '[aria-selected="true"]',
          target: undefined,
          visible: true,
        })
      }
      await new Promise(resolve => window.setTimeout(resolve, 0))

      const target = findDesktopControlElements(targetSelector)[0]
      if (!target) throw new Error(`Unable to find target selector "${targetSelector}"`)
      if (!desktopControlElementEnabled(target)) {
        throw new Error(`Target selector "${targetSelector}" is disabled`)
      }
      target.click()
      return target.textContent?.trim() ?? ''
    }
    case 'clickIfPresent': {
      const element = findDesktopControlElements(command.selector).find(
        desktopControlElementEnabled
      )
      if (!element) return 'missing'
      element.click()
      return 'clicked'
    }
    case 'deferredClick': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      if (!desktopControlElementEnabled(element)) {
        throw new Error(`Selector "${command.selector}" is disabled`)
      }
      window.setTimeout(() => element.click(), 100)
      return element.textContent?.trim() ?? ''
    }
    case 'clickWhenEnabled': {
      startConversationDiagnosticCapture()
      return waitForDesktopControlElement({ ...command, enabled: true }, element => {
        element.click()
        return element.textContent?.trim() ?? ''
      })
    }
    case 'chooseWhenEnabled': {
      const target = command.target
      const result = await waitForDesktopControlElement(
        { ...command, target: undefined, enabled: true, visible: true },
        element => {
          // A selected view can replace its switcher with a static current-page label.
          if (target && element.matches('span[aria-current="page"]') && element.matches(target)) {
            return element.textContent?.trim() ?? ''
          }
          return chooseDesktopControlChoice(
            element,
            command.value ?? '',
            command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
            target
              ? () => findDesktopControlElements(target).some(desktopControlElementVisible)
              : undefined
          )
        },
        desktopControlChoiceEnabled
      )
      if (target) {
        await waitForDesktopControlElement({
          ...command,
          selector: target,
          target: undefined,
          enabled: false,
          visible: true,
        })
      }
      return result
    }
    case 'setExpanded': {
      const expected = command.value
      if (expected !== 'true' && expected !== 'false') {
        throw new Error('setExpanded requires a true or false value')
      }
      return waitForDesktopControlElement({ ...command, enabled: true }, element => {
        const expanded = element.getAttribute('aria-expanded')
        if (expanded !== 'true' && expanded !== 'false') {
          throw new Error(`Selector "${command.selector}" has no valid aria-expanded state`)
        }
        if (expanded !== expected) element.click()
        return element.textContent?.trim() ?? ''
      })
    }
    case 'clickDescendantInElementWithText': {
      const text = command.text ?? ''
      const targetSelector = command.target?.trim()
      if (!text) throw new Error('clickDescendantInElementWithText requires text')
      if (!targetSelector) throw new Error('clickDescendantInElementWithText requires target')
      const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
      const startedAt = Date.now()
      let lastFailure = `Unable to find selector "${command.selector}" containing "${text}"`
      while (Date.now() - startedAt < timeoutMs) {
        const container = findDesktopControlElements(command.selector).find(
          element =>
            (!command.visible || desktopControlElementVisible(element)) &&
            (element.textContent ?? '').includes(text)
        )
        const target = container?.querySelector<HTMLElement>(targetSelector)
        if (
          target &&
          (!command.visible || desktopControlElementVisible(target)) &&
          desktopControlElementEnabled(target)
        ) {
          target.scrollIntoView({ block: 'center', inline: 'nearest' })
          target.click()
          return target.textContent?.trim() ?? ''
        }
        if (container && !target) {
          lastFailure = `Unable to find descendant "${targetSelector}" inside "${command.selector}"`
        } else if (target && command.visible && !desktopControlElementVisible(target)) {
          lastFailure = `Descendant "${targetSelector}" inside "${command.selector}" is hidden`
        } else if (target && !desktopControlElementEnabled(target)) {
          lastFailure = `Descendant "${targetSelector}" inside "${command.selector}" is disabled`
        }
        await waitForDesktopControlTick()
      }
      throw new Error(lastFailure)
    }
    case 'clickElementWithText': {
      const text = command.text ?? ''
      if (!text) throw new Error('clickElementWithText requires text')
      const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
      const startedAt = Date.now()
      while (Date.now() - startedAt < timeoutMs) {
        const elements = findDesktopControlElements(command.selector).filter(
          candidate =>
            (!command.visible || desktopControlElementRendered(candidate)) &&
            desktopControlElementEnabled(candidate) &&
            (candidate.textContent ?? '').includes(text)
        )
        for (const element of elements) {
          element.scrollIntoView({ block: 'center', inline: 'nearest' })
          if (command.visible && !desktopControlElementVisible(element)) continue
          element.click()
          return element.textContent?.trim() ?? ''
        }
        await waitForDesktopControlTick()
      }
      throw new Error(`Unable to click selector "${command.selector}" containing "${text}"`)
    }
    case 'markElementWithText': {
      const text = command.text ?? ''
      const value = command.value?.trim()
      if (!text) throw new Error('markElementWithText requires text')
      if (!value) throw new Error('markElementWithText requires value')
      const timeoutMs = command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
      const startedAt = Date.now()
      while (Date.now() - startedAt < timeoutMs) {
        const element = findDesktopControlElements(command.selector).find(
          candidate =>
            (!command.visible || desktopControlElementVisible(candidate)) &&
            (candidate.textContent ?? '').includes(text)
        )
        if (element) {
          element.dataset.e2eAnchorId = value
          return element.dataset.testid ?? element.textContent?.trim() ?? ''
        }
        await waitForDesktopControlTick()
      }
      const candidates = findDesktopControlElements(command.selector)
        .slice(0, 20)
        .map(candidate => ({
          tagName: candidate.tagName.toLowerCase(),
          testId: candidate.dataset.testid ?? null,
        }))
      throw new Error(
        `Unable to find selector "${command.selector}" containing the requested text; candidateCount=${findDesktopControlElements(command.selector).length}; candidates=${JSON.stringify(candidates)}`
      )
    }
    case 'fill': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      await fillDesktopControlElement(element, command.value ?? '', command.id)
      return element.textContent?.trim() ?? ''
    }
    case 'composeInput': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const values: unknown = JSON.parse(command.value ?? '[]')
      if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) {
        throw new Error('composeInput values must be an array of strings')
      }
      return JSON.stringify(await composeDesktopInput(element, values, waitForDesktopControlTick))
    }
    case 'finishAnimations': {
      let finishedCount = 0
      for (const animation of document.getAnimations()) {
        try {
          animation.finish()
          finishedCount += 1
        } catch {
          // Infinite animations cannot be finished and are unrelated to layout settling.
        }
      }
      return String(finishedCount)
    }
    case 'startRuntimeStreamDiagnostics':
      startRuntimeStreamDiagnostics()
      return 'started'
    case 'stopRuntimeStreamDiagnostics':
      stopRuntimeStreamDiagnostics()
      return JSON.stringify(getRuntimeStreamDiagnostics())
    case 'getWorkbenchDebugSnapshot':
      if (command.value === 'pane-activity') {
        const { pane } = getWorkbenchDebugSnapshot()
        return JSON.stringify({
          taskId: pane?.currentRuntimeTask?.taskId,
          isBusy: pane?.status.isBusy,
        })
      }
      if (command.value === 'state-only') return JSON.stringify(getWorkbenchDebugSnapshot())
      return JSON.stringify({
        ...getWorkbenchDebugSnapshot(),
        conversationRendering: await collectConversationRenderingDiagnostics(capability =>
          invokeDesktopHost(capability)
        ),
        issueDrawers: collectIssueDrawerDiagnostics(),
        runtimeStream: getRuntimeStreamDiagnostics(),
        desktopControlTransport: getDesktopControlDiagnostics(),
        nativeTerminalKeys: getNativeTerminalDiagnostics(),
        timeOrigin: performance.timeOrigin,
        network: performance.getEntriesByType('resource').map(entry => {
          const timing = entry as PerformanceResourceTiming
          return {
            path: new URL(timing.name, location.href).pathname,
            initiatorType: timing.initiatorType,
            startTime: timing.startTime,
            duration: timing.duration,
            fetchStart: timing.fetchStart,
            connectStart: timing.connectStart,
            connectEnd: timing.connectEnd,
            requestStart: timing.requestStart,
            responseStart: timing.responseStart,
            responseEnd: timing.responseEnd,
            nextHopProtocol: timing.nextHopProtocol,
            serverTiming: timing.serverTiming.map(({ name, description }) => ({
              name,
              description,
            })),
          }
        }),
        ...(command.value
          ? {
              pluginDeviceSyncInFlight: hasInFlightPluginDeviceSync(command.value),
              systemPressure: await invokeDesktopHost('maintenance.getSystemPressure'),
            }
          : {}),
      })
    case 'getLocalHarnessDiagnostics':
      return JSON.stringify(await collectLocalHarnessDiagnostics())
    case 'getConversationDiagnosticsSnapshot':
      return JSON.stringify(getConversationDiagnosticsSnapshot())
    case 'startComponentRenderDiagnosticCapture': {
      startComponentRenderDiagnosticCapture()
      const key = Symbol.for('wework:component-render-diagnostics')
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: {
          phase: setComponentRenderDiagnosticPhase,
          stop() {
            const snapshot = stopComponentRenderDiagnosticCapture()
            Reflect.deleteProperty(globalThis, key)
            return snapshot
          },
        },
      })
      return JSON.stringify({ started: true })
    }
    case 'setConversationFrameProbeEnabled': {
      if (command.value !== 'true' && command.value !== 'false') {
        throw new Error('Conversation frame probe value must be true or false')
      }
      const enabled = command.value === 'true'
      setConversationFrameProbeEnabled(enabled)
      return JSON.stringify({ enabled })
    }
    case 'getComposerDiagnosticsSnapshot':
      return JSON.stringify(getComposerDiagnosticsSnapshot())
    case 'getImageLoadState':
      return JSON.stringify(
        findDesktopControlElements(command.selector).map(element => {
          if (!(element instanceof HTMLImageElement)) {
            throw new Error('Image diagnostics require an image selector')
          }
          return {
            ...(command.value === 'includeSource'
              ? { src: element.getAttribute('src') ?? '' }
              : {}),
            complete: element.complete,
            naturalWidth: element.naturalWidth,
            naturalHeight: element.naturalHeight,
            sourceProtocol: new URL(element.currentSrc || element.src, window.location.href)
              .protocol,
          }
        })
      )
    case 'getPluginImageRequestTimings': {
      const path = command.value
      if (
        !path ||
        path.length > 32768 ||
        !(path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\'))
      ) {
        throw new Error('Plugin image timing diagnostics require an absolute image path')
      }
      const completed = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      return JSON.stringify(
        completed
          .filter(resource => {
            const url = new URL(resource.name, window.location.href)
            return (
              url.origin === window.location.origin &&
              url.pathname === '/wework/executor/v1/plugin-image' &&
              url.searchParams.get('path') === path
            )
          })
          .map(resource => ({
            initiatorType: resource.initiatorType,
            responseStatus:
              (resource as PerformanceResourceTiming & { responseStatus?: number })
                .responseStatus ?? null,
            startedAt: performance.timeOrigin + resource.startTime,
            completedAt: performance.timeOrigin + resource.startTime + resource.duration,
          }))
      )
    }
    case 'getComposerPluginInventoryDiagnostics': {
      const { getPluginInventoryDiagnostics } =
        await import('@/features/plugins/pluginMarketplaceCache')
      const { getPluginCatalogRevalidationDiagnostics } =
        await import('@/features/plugins/pluginRefreshDiagnostics')
      const pluginService = resolveRuntimeProviderExtension('plugins')
      const peekLocalInstalledPluginInventory = () => pluginService.peekInstalledInventory()
      const installed = peekLocalInstalledPluginInventory()
      return JSON.stringify({
        sharedInventory: getPluginInventoryDiagnostics(),
        catalogRevalidation: getPluginCatalogRevalidationDiagnostics(),
        installedSourceReads: pluginSourceReadDiagnostics(installed?.sourceReads),
        composerApps: getComposerApps().map(app => ({
          id: app.id,
          isAccessible: app.isAccessible,
          isEnabled: app.isEnabled,
          name: app.name,
          pluginKey: app.pluginKey ?? null,
          source: app.source,
        })),
        installedPlugins: (installed?.items ?? []).map(plugin => ({
          enabled: plugin.spec.enabled,
          installState: plugin.spec.installState,
          marketplace: plugin.spec.source.marketplace,
          name: plugin.metadata.name,
          pluginKey: plugin.spec.source.pluginKey,
          skillCount: plugin.spec.components.skills.length,
        })),
      })
    }
    case 'reconcileLocalPluginCatalog': {
      const state = await resolveRuntimeProviderExtension('plugins')
        .createLocalPluginApi()
        .readState({
          mergeAllMarketplaces: true,
          marketplaceKinds: ['local'],
          refresh: true,
        })
      return JSON.stringify(state.marketplaceItems.map(item => String(item.id)))
    }
    case 'readLocalPluginDiskInventory': {
      const readLocalInstalledInventoryFromDisk = () =>
        resolveRuntimeProviderExtension('plugins').readLocalInstalledInventoryFromDisk()
      const read = await readLocalInstalledInventoryFromDisk()
      return JSON.stringify({
        deviceId: read.deviceId,
        partial: Boolean(read.partial),
        sourceReads: pluginSourceReadDiagnostics(read.sourceReads),
      })
    }
    case 'getPluginSyncDiagnostics': {
      const deviceId = command.value?.trim()
      if (!deviceId) throw new Error('getPluginSyncDiagnostics requires a device id')
      // Checking the renderer lease does not need a backend RPC or the catalog history.
      if (command.target === 'inFlight') return String(hasInFlightPluginDeviceSync(deviceId))
      const { getLocalExecutorCloudConnectionStatus } =
        await import('@/features/cloud-connection/localExecutorCloudConnectionStatus')
      const backend = await requestLocalExecutor<{ configured: boolean; connected: boolean }>(
        'executor.backend.status'
      )
      return JSON.stringify({
        deviceId,
        backend: { configured: backend.configured, connected: backend.connected },
        rendererConnected: getLocalExecutorCloudConnectionStatus().connected,
        inFlight: hasInFlightPluginDeviceSync(deviceId),
        localCatalogReads: ['started', 'completed', 'failed']
          .flatMap(phase =>
            performance
              .getEntriesByName(`wework:plugin-local-catalog:${phase}`, 'mark')
              .map(entry => ({
                phase,
                time: entry.startTime,
                startedAt:
                  phase === 'started' ? entry.startTime : (entry as PerformanceMark).detail,
              }))
          )
          .sort((left, right) => left.time - right.time),
      })
    }
    case 'getComposerFocusSnapshot': {
      const activeElement = document.activeElement
      const inputs = findDesktopControlElements('[data-testid="chat-message-input"]').map(input => {
        const rect = input.getBoundingClientRect()
        return {
          active: input === activeElement,
          contentEditable: input.getAttribute('contenteditable'),
          height: Math.round(rect.height),
          width: Math.round(rect.width),
          visible: desktopControlElementVisible(input),
        }
      })
      return JSON.stringify({
        activeElement: activeElement
          ? {
              tagName: activeElement.tagName.toLowerCase(),
              testId: activeElement.getAttribute('data-testid'),
            }
          : null,
        inputs,
      })
    }
    case 'getActiveElementTestId':
      return document.activeElement?.getAttribute('data-testid') ?? ''
    case 'getLocalExecutorStatus':
      return JSON.stringify(await getLocalExecutorStatus())
    case 'runPluginAutoUpdatePass': {
      const { runRealPluginAutoUpdatePass } = await import('./plugin-auto-update')
      return JSON.stringify(
        await runRealPluginAutoUpdatePass(
          command.value?.trim() ?? '',
          getDesktopE2ERuntimeConfig().cloudToken ??
            import.meta.env.VITE_WEWORK_E2E_CLOUD_TOKEN?.trim() ??
            null
        )
      )
    }
    case 'getPluginRuntimeIdentityDiagnostics': {
      const apiBaseUrl = command.value?.trim()
      if (!apiBaseUrl) {
        throw new Error('getPluginRuntimeIdentityDiagnostics requires an API base URL')
      }
      const { ensureLocalExecutorAvailable, getKnownLocalExecutorDeviceId } =
        await import('@/desktop/localExecutor')
      const { describeDshExecutor } = await import('@/api/dsh/executorTransport')
      const { resolveLocalPluginDeviceRouteId } = await import('@/features/plugins/pluginDeviceApi')
      const status = await ensureLocalExecutorAvailable()
      const deviceId = getKnownLocalExecutorDeviceId()
      if (!deviceId) throw new Error('Plugin Runtime identity is unavailable')
      const pluginDeviceRouteId = await resolveLocalPluginDeviceRouteId(deviceId, {
        apiBaseUrl,
        token:
          getDesktopE2ERuntimeConfig().cloudToken ??
          import.meta.env.VITE_WEWORK_E2E_CLOUD_TOKEN?.trim() ??
          null,
      })
      return JSON.stringify({
        status,
        description: await describeDshExecutor(),
        deviceId,
        pluginDeviceRouteId,
      })
    }
    case 'getBundledPluginUpdates': {
      const marketplace = getInitializedBundledPluginMarketplace()
      return JSON.stringify({
        marketplace,
        states: Object.fromEntries(
          (marketplace?.defaultPluginNames ?? []).map(name => [
            name,
            getBundledPluginUpdateState(name),
          ])
        ),
      })
    }
    case 'ensureBundledPluginUpdated': {
      const name = command.value ?? ''
      await ensureBundledPluginInstalled(name)
      return JSON.stringify({
        marketplace: getInitializedBundledPluginMarketplace(),
        state: getBundledPluginUpdateState(name),
      })
    }
    case 'uninstallInstalledPlugin': {
      const pluginId = command.value ?? ''
      if (!pluginId) throw new Error('uninstallInstalledPlugin requires a plugin id')
      await resolveRuntimeProviderExtension('plugins')
        .createLocalPluginApi()
        .uninstallInstalledPlugin(pluginId)
      return ''
    }
    case 'getLocalExecutorLog':
      return JSON.stringify(await readLocalExecutorLog())
    case 'previewPluginImport': {
      const input = JSON.parse(command.value ?? '{}') as {
        archivePath?: string
        marketplacePath?: string
      }
      if (!input.archivePath || !input.marketplacePath) {
        throw new Error('previewPluginImport requires archivePath and marketplacePath')
      }
      return JSON.stringify(
        await requestLocalExecutor('executor.plugins.import_package.preview', {
          archivePath: input.archivePath,
          marketplacePath: input.marketplacePath,
        })
      )
    }
    case 'importPluginPackage': {
      const input = JSON.parse(command.value ?? '{}') as {
        preview?: LocalPluginImportPreview
        overwrite?: boolean
      }
      if (!input.preview?.valid) {
        throw new Error('importPluginPackage requires a valid import preview')
      }
      return JSON.stringify(
        await resolveRuntimeProviderExtension('plugins')
          .createLocalPluginApi()
          .importPluginPackage(input.preview, input.overwrite === true)
      )
    }
    case 'deleteLocalPluginPackage': {
      const input = JSON.parse(command.value ?? '{}') as {
        pluginId?: string
        pluginName?: string
      }
      if (!input.pluginId || !input.pluginName) {
        throw new Error('deleteLocalPluginPackage requires pluginId and pluginName')
      }
      const api = resolveRuntimeProviderExtension('plugins').createLocalPluginApi()
      await api.uninstallInstalledPlugin(input.pluginId)
      await api.deletePersonalPlugin(input.pluginName)
      return ''
    }
    case 'hover':
      return hoverDesktopControlElement(command.selector)
    case 'focus':
      return focusDesktopControlElement(command.selector)
    case 'pointerLeave':
      return leaveDesktopControlElement(command.selector, command.target)
    case 'pointerDown':
      return pressDesktopControlPointer(command.selector)
    case 'pointerClick':
      // Keep one gesture together across transient hover UI, without transport gaps.
      return pressDesktopControlPointer(command.selector, true)
    case 'pointerDownOnly': {
      await invokeDesktopHost('e2e.focusMainWindow')
      const result = startDesktopControlPointer(command.selector)
      await waitForDesktopControlTick()
      return result
    }
    case 'pointerUp': {
      const result = endDesktopControlPointer()
      await waitForDesktopControlTick()
      return result
    }
    case 'navigate': {
      const appPath = normalizeAppPath(command.value ?? '/')
      window.history.pushState(null, '', joinAppPath(getRuntimeConfig().appBasePath, appPath))
      dispatchNavigationEvents()
      return stripAppBasePath(window.location.pathname)
    }
    case 'pointerMove':
      return moveDesktopControlPointer(command)
    case 'press': {
      return pressDesktopControlKey(command.selector, command.key ?? '')
    }
    case 'projectWorkbenchControl': {
      const result = await invokeDesktopHost('e2e.projectWorkbenchFrame', {
        windowLabel: getDesktopWindowLabel(),
        action: command.target ?? 'inspect',
        testId: command.selector,
        value: command.value,
      })
      return JSON.stringify(result)
    }
    case 'nativePress': {
      return pressNativeDesktopControlKey(
        command.selector,
        command.key ?? '',
        'press',
        command.target ? { selector: command.target, timeoutMs: command.timeoutMs } : undefined
      )
    }
    case 'nativeKeyDownOnly': {
      return pressNativeDesktopControlKey(command.selector, command.key ?? '', 'down')
    }
    case 'measureTaskShortcutReveal':
      return measureNativeKeyReveal(command)
    case 'nativeKeyUp': {
      return pressNativeDesktopControlKey(command.selector, command.key ?? '', 'up')
    }
    case 'select': {
      return waitForDesktopControlElement({ ...command, enabled: true }, element => {
        return selectDesktopControlChoice(
          element,
          command.value ?? '',
          command.by,
          command.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          command.includeOptionsOnError
        )
      })
    }
    case 'submit': {
      const element = findDesktopControlElements(command.selector)[0]
      if (!element) throw new Error(`Unable to find selector "${command.selector}"`)
      const form = element instanceof HTMLFormElement ? element : element.closest('form')
      if (!form) throw new Error(`Selector "${command.selector}" is not associated with a form`)
      if (command.value !== undefined) {
        await fillDesktopControlElement(element, command.value, command.id)
      }
      form.requestSubmit()
      return ''
    }
    case 'selectText':
      return selectDesktopControlText(command.selector, command.value ?? '')
    case 'selectTerminalText':
      return selectDesktopControlTerminalText(command.selector, command.value ?? '')
    case 'terminalInput':
      return inputDesktopControlTerminal(command.selector, command.value ?? '')
    case 'setSelectionOffset':
      return setDesktopControlSelectionOffset(command.selector, command.value ?? '')
  }

  const extensionResult = await desktopControlExtension.execute(command)
  if (extensionResult.handled) return extensionResult.value
  throw new Error(`Unsupported desktop control action: ${command.action}`)
}

async function postDesktopControlResult(url: string, result: DesktopControlResult): Promise<void> {
  const startedAt = Date.now()
  let lastTick = startedAt
  let maxEventLoopLagMs = 0
  let response: Response | undefined
  const probe = window.setInterval(() => {
    maxEventLoopLagMs = Math.max(maxEventLoopLagMs, Date.now() - lastTick - 100)
    lastTick = Date.now()
  }, 100)
  try {
    response = await fetch(`${url}/results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...desktopControlHeaders() },
      body: JSON.stringify(result),
    })
    await response.arrayBuffer()
    if (!response.ok) {
      throw new Error(`Desktop E2E control result failed with ${response.status}`)
    }
  } finally {
    window.clearInterval(probe)
    logRuntimeTaskCreateStage(
      'desktop-control-result-transport',
      {
        commandId: result.id,
        clientId: result.clientId,
        startedAt,
        elapsedMs: Date.now() - startedAt,
        maxEventLoopLagMs: Math.max(maxEventLoopLagMs, Date.now() - lastTick - 100),
        responseStatus: response?.status ?? null,
        serverReceivedAt: response?.headers.get('X-Wework-Control-Received-At') ?? null,
        visibility: document.visibilityState,
      },
      'debug'
    )
  }
}

function desktopControlPageState() {
  return { visibility: document.visibilityState, hasFocus: document.hasFocus() }
}

async function postDesktopControlStarted(
  url: string,
  command: DesktopControlCommand,
  clientId: string
): Promise<void> {
  const startedAt = Date.now()
  const startState = desktopControlPageState()
  let lastTick = startedAt
  let maxEventLoopLagMs = 0
  const probe = window.setInterval(() => {
    maxEventLoopLagMs = Math.max(maxEventLoopLagMs, Date.now() - lastTick - 100)
    lastTick = Date.now()
  }, 100)
  let response: Response
  let headersAt: number
  let completedAt: number
  let headersState: ReturnType<typeof desktopControlPageState>
  let endState: ReturnType<typeof desktopControlPageState>
  try {
    response = await fetch(`${url}/started`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...desktopControlHeaders() },
      body: JSON.stringify({ id: command.id, clientId }),
    })
    headersAt = Date.now()
    headersState = desktopControlPageState()
    await response.arrayBuffer()
    completedAt = Date.now()
    endState = desktopControlPageState()
  } finally {
    window.clearInterval(probe)
    maxEventLoopLagMs = Math.max(maxEventLoopLagMs, Date.now() - lastTick - 100)
  }
  if (!response.ok) {
    throw new Error(`Desktop E2E control start acknowledgement failed with ${response.status}`)
  }
  if (Date.now() - startedAt > 1000) {
    logRuntimeTaskCreateStage(
      'desktop-control-slow-start-acknowledgement',
      {
        commandId: command.id,
        action: command.action,
        startedAt,
        elapsedMs: Date.now() - startedAt,
        maxEventLoopLagMs,
        headersElapsedMs: headersAt - startedAt,
        bodyElapsedMs: completedAt - headersAt,
        startState,
        headersState,
        endState,
        serverReceivedAt: response.headers.get('X-Wework-Control-Received-At'),
        visibility: document.visibilityState,
      },
      'debug'
    )
  }
}

export async function runDesktopControlClient(url: string, windowLabel: string): Promise<void> {
  const clientId = crypto.randomUUID()
  let lastRuntimeCommandId: string | undefined
  const pollForCommand = () => {
    recordDesktopControlPhase('poll-started')
    return fetch(`${url}/commands?clientId=${encodeURIComponent(clientId)}&wait=1`, {
      cache: 'no-store',
      headers: desktopControlHeaders(),
    })
  }
  await waitForDesktopControlTick()
  const readyResponse = await fetch(`${url}/ready`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...desktopControlHeaders() },
    body: JSON.stringify({ clientId, location: window.location.href, windowLabel }),
  })
  await readyResponse.arrayBuffer()
  if (!readyResponse.ok) {
    throw new Error(`Desktop E2E control registration failed with ${readyResponse.status}`)
  }
  let commandRequest = pollForCommand()

  while (true) {
    try {
      const response = await commandRequest
      recordDesktopControlPhase('poll-headers-received')
      if (response.status === 410) return
      if (response.status === 204) {
        commandRequest = pollForCommand()
        continue
      }
      if (!response.ok) {
        throw new Error(`Desktop E2E control command failed with ${response.status}`)
      }
      const command = (await response.json()) as DesktopControlCommand
      recordDesktopControlPhase('command-decoded', command)
      const diagnostic = { commandId: command.id, action: command.action, clientId }
      logRuntimeTaskCreateStage('desktop-control-received', diagnostic, 'debug')
      if (command.action === 'fetchLocalRuntime') {
        // Native owns admission and reporting, so Renderer scheduling cannot
        // consume the Runtime action's budget or delay its completed result.
        // The queue can send its current command again before Native acknowledges
        // admission. A delayed poll response can arrive after Native has finished.
        if (lastRuntimeCommandId === command.id) {
          await waitForDesktopControlTick()
        } else {
          lastRuntimeCommandId = command.id
          void dispatchDesktopRuntimeControl(command, clientId).catch(error => {
            console.error('[Wework] Desktop E2E Runtime request failed:', error)
          })
        }
        commandRequest = pollForCommand()
        continue
      }
      await postDesktopControlStarted(url, command, clientId)
      recordDesktopControlPhase('start-acknowledged', command)
      logRuntimeTaskCreateStage('desktop-control-start-acknowledged', diagnostic, 'debug')
      const completion = completeDesktopControlCommand(
        command,
        clientId,
        async command => {
          try {
            return await executeDesktopControlCommand(command)
          } finally {
            recordDesktopControlPhase('action-completed', command)
          }
        },
        async result => {
          await postDesktopControlResult(url, result)
          recordDesktopControlPhase('result-acknowledged', command)
        }
      )
      const result = await completion
      if (result.ok) {
        if (command.action === 'closeMainWindowToTray') {
          await invokeDesktopHost('e2e.hideMainWindow')
        } else if (command.action === 'requestMainWindowClose') {
          await invokeDesktopHost('e2e.closeMainWindow')
        } else if (command.action === 'requestStartupSplashClose') {
          await invokeDesktopHost('e2e.closeStartupSplash')
        } else if (command.action === 'restartCoreDsh') {
          // A Core DSH restart replaces this renderer, so acknowledge the
          // command before starting it. The scenario verifies the replacement
          // through the next control-client ready event.
          await invokeDesktopHost('runtime.restartCoreDsh')
          return
        } else if (command.action === 'reloadMainWindow') {
          window.location.reload()
          return
        } else if (command.action === 'refreshFromApplicationMenu') {
          const activated = await invokeDesktopHost('e2e.activateApplicationMenu', {
            id: 'view.refresh',
          })
          if (!activated) throw new Error('View > Refresh is unavailable')
          return
        }
      }
      commandRequest = pollForCommand()
    } catch (error) {
      recordDesktopControlPhase('client-error')
      console.error('[Wework] Desktop E2E control client failed:', error)
      await waitForDesktopControlTick()
      commandRequest = pollForCommand()
    }
  }
}

export function installDesktopControlClient() {
  if (!isDesktopRuntime()) return
  const url = desktopControlUrl()
  const windowLabel = getDesktopE2ERuntimeConfig().windowLabel ?? getDesktopWindowLabel()
  if (
    !url ||
    (windowLabel !== 'main' &&
      windowLabel !== 'popout-window' &&
      windowLabel !== 'process-explorer' &&
      windowLabel !== 'system-drag-panel' &&
      !windowLabel.startsWith('workspace-') &&
      !windowLabel.startsWith('plugin-development-'))
  ) {
    return
  }
  void runDesktopControlClient(url, windowLabel)
}
