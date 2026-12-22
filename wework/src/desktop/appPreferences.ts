import {
  defaultQuickPhrases,
  normalizeQuickPhraseStep,
  type QuickPhraseEntry,
} from '@wegent/chat-core/composer-quick-phrases'
export {
  defaultQuickPhrases,
  type QuickPhraseEntry,
  type QuickPhrase,
  type QuickPhraseMode,
} from '@wegent/chat-core/composer-quick-phrases'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  INTERACTIONS_PATH,
  INTERACTIONS_TAB_ID,
} from '@/features/notifications/RuntimeInteractionsContext'
import type { ModelSelectionConfig } from '@/types/api'
import {
  defaultLocalHarnessPreferences,
  normalizeLocalHarnessPreferences,
  type LocalHarnessPreference,
} from '@/lib/local-harness'

import { DEFAULT_CONTEXT_COMPACTION_THRESHOLD } from '@wegent/chat-core/runtime-context-usage'
import {
  normalizeAppearanceThemeSnapshot,
  type AppearanceThemeSnapshot,
} from '../../electron/src/host/appearance-theme-contract'
import { isRetiredWorkspaceTabRoute } from '../../electron/src/host/fixed-workspace-window-restore'
export type { AppearanceThemeSnapshot } from '../../electron/src/host/appearance-theme-contract'
export { DEFAULT_CONTEXT_COMPACTION_THRESHOLD } from '@wegent/chat-core/runtime-context-usage'
export const CONTEXT_COMPACTION_THRESHOLD_MIN = 1
export const CONTEXT_COMPACTION_THRESHOLD_MAX = 100

export function clampContextCompactionThreshold(value: number): number {
  return Math.min(
    CONTEXT_COMPACTION_THRESHOLD_MAX,
    Math.max(CONTEXT_COMPACTION_THRESHOLD_MIN, Math.round(value))
  )
}

export interface AppPreferences {
  workbenchMode: WorkbenchMode
  appearanceMode: AppearanceModePreference
  appearanceThemeSnapshot: AppearanceThemeSnapshot | null
  closeToTrayEnabled: boolean
  showMainWindowOnLaunch: boolean
  fixedWorkspaceTabs: FixedWorkspaceTabPreference[]
  startupWorkspaceTabId: string
  systemDragEnabled: boolean
  preventSleepWhileTasksRunning: boolean
  closeToTrayHintSeen: boolean
  language: AppLanguagePreference
  terminalContextInjectionEnabled: boolean
  contextCompactionThreshold: number
  experimentalFeaturesEnabled: boolean
  collaborationExperienceEnabled: boolean
  localCodexSubscriptionEnabled: boolean
  persistentModeEnabled: boolean
  telemetryConsentAsked: boolean
  telemetryConsentRevision: number
  detailedTelemetryEnabled: boolean
  telemetryEnabled: boolean
  performanceRecordingEnabled: boolean
  runtimeTokenMetricsEnabled: boolean
  windowActivationDiagnosticsEnabled: boolean
  supervisorPrinciples: string
  supervisorModelSelection: ModelSelectionConfig | null
  projectAiModelSelection: ModelSelectionConfig | null
  supervisorIntervalSeconds: number
  trayUnreadEnabled: boolean
  trayRunningEnabled: boolean
  trayUsageEnabled: boolean
  trayWegentUsageEnabled: boolean
  browserExternalLinkTarget: BrowserLinkTarget
  browserLocalLinkTarget: BrowserLinkTarget
  browserDownloadDirectory: string | null
  browserFullControl: boolean
  browserAskBeforeDownload: boolean
  appshotsPlaySound: boolean
  appshotsShortcut: string | null
  computerUseEnabled?: boolean
  popoutWindowShortcut: string | null
  popoutWindowProjectlessDefaultEnabled: boolean
  friendlyTaskTitlesEnabled: boolean
  friendlyTaskTitleModel: FriendlyTaskTitleModelConfig | null
  replyPredictionsEnabled: boolean
  changeRequestStatusEnabled: boolean
  quickPhrases: QuickPhraseEntry[]
  localHarnesses: LocalHarnessPreference[]
  cloudConnection: Record<string, unknown> | null
}

export interface FriendlyTaskTitleModelConfig {
  modelName: string
  modelType: ModelSelectionConfig['modelType']
  executionModelId: string
  executionModelType: ModelSelectionConfig['modelType']
  options?: ModelSelectionConfig['options']
}

export const QUICK_PHRASE_STASH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function stashCreatedAt(phrase: Pick<QuickPhraseEntry, 'id' | 'createdAt'>): number | null {
  if (typeof phrase.createdAt === 'number' && Number.isFinite(phrase.createdAt)) {
    return phrase.createdAt
  }
  if (!phrase.id.startsWith('stash-')) return null
  const timestamp = Number(phrase.id.slice('stash-'.length).split('-')[0])
  return Number.isFinite(timestamp) ? timestamp : null
}

export function isExpiredQuickPhraseStash(phrase: QuickPhraseEntry, now = Date.now()): boolean {
  if (!phrase.id.startsWith('stash-')) return false
  const createdAt = stashCreatedAt(phrase)
  return createdAt !== null && now - createdAt >= QUICK_PHRASE_STASH_MAX_AGE_MS
}

export type AppLanguagePreference = 'system' | 'zh-CN' | 'en'
export type AppearanceModePreference = 'light' | 'dark' | 'system'
export type BrowserLinkTarget = 'system' | 'wework'
export type WorkbenchMode = 'focus' | 'developer'
export type FixedWorkspaceTabKind = 'task' | 'board' | 'agent' | 'auxiliary' | 'smart_app'

export interface FixedWorkspaceTabPreference {
  id: string
  kind: FixedWorkspaceTabKind
  installationId?: string
  title?: string
  contentRoute?: string
  windowLabel?: string
}

export interface AppPreferencesPatch {
  workbenchMode?: WorkbenchMode
  appearanceMode?: AppearanceModePreference
  appearanceThemeSnapshot?: AppearanceThemeSnapshot | null
  closeToTrayEnabled?: boolean
  showMainWindowOnLaunch?: boolean
  fixedWorkspaceTabs?: FixedWorkspaceTabPreference[]
  startupWorkspaceTabId?: string
  systemDragEnabled?: boolean
  preventSleepWhileTasksRunning?: boolean
  closeToTrayHintSeen?: boolean
  language?: AppLanguagePreference
  terminalContextInjectionEnabled?: boolean
  contextCompactionThreshold?: number
  experimentalFeaturesEnabled?: boolean
  collaborationExperienceEnabled?: boolean
  localCodexSubscriptionEnabled?: boolean
  persistentModeEnabled?: boolean
  telemetryConsentAsked?: boolean
  detailedTelemetryEnabled?: boolean
  detailedTelemetryDestination?: { host: string; projectKey: string } | null
  telemetryEnabled?: boolean
  performanceRecordingEnabled?: boolean
  runtimeTokenMetricsEnabled?: boolean
  windowActivationDiagnosticsEnabled?: boolean
  supervisorPrinciples?: string
  supervisorModelSelection?: ModelSelectionConfig | null
  projectAiModelSelection?: ModelSelectionConfig | null
  supervisorIntervalSeconds?: number
  trayUnreadEnabled?: boolean
  trayRunningEnabled?: boolean
  trayUsageEnabled?: boolean
  trayWegentUsageEnabled?: boolean
  browserExternalLinkTarget?: BrowserLinkTarget
  browserLocalLinkTarget?: BrowserLinkTarget
  browserDownloadDirectory?: string | null
  browserFullControl?: boolean
  browserAskBeforeDownload?: boolean
  appshotsPlaySound?: boolean
  appshotsShortcut?: string | null
  computerUseEnabled?: boolean
  popoutWindowShortcut?: string | null
  popoutWindowProjectlessDefaultEnabled?: boolean
  friendlyTaskTitlesEnabled?: boolean
  friendlyTaskTitleModel?: FriendlyTaskTitleModelConfig | null
  replyPredictionsEnabled?: boolean
  changeRequestStatusEnabled?: boolean
  quickPhrases?: QuickPhraseEntry[]
  localHarnesses?: LocalHarnessPreference[]
  cloudConnection?: Record<string, unknown> | null
}

export const defaultAppPreferences: AppPreferences = {
  workbenchMode: 'developer',
  appearanceMode: 'system',
  appearanceThemeSnapshot: null,
  closeToTrayEnabled: true,
  showMainWindowOnLaunch: true,
  fixedWorkspaceTabs: [
    { id: 'fixed-task', kind: 'task' },
    { id: 'fixed-board', kind: 'board' },
    { id: 'fixed-agent', kind: 'agent' },
    { id: INTERACTIONS_TAB_ID, kind: 'auxiliary', contentRoute: INTERACTIONS_PATH },
  ],
  startupWorkspaceTabId: 'fixed-task',
  systemDragEnabled: true,
  preventSleepWhileTasksRunning: true,
  closeToTrayHintSeen: false,
  language: 'zh-CN',
  terminalContextInjectionEnabled: true,
  contextCompactionThreshold: DEFAULT_CONTEXT_COMPACTION_THRESHOLD,
  experimentalFeaturesEnabled: false,
  collaborationExperienceEnabled: false,
  localCodexSubscriptionEnabled: true,
  persistentModeEnabled: false,
  telemetryConsentAsked: false,
  telemetryConsentRevision: 0,
  detailedTelemetryEnabled: false,
  telemetryEnabled: false,
  performanceRecordingEnabled: false,
  runtimeTokenMetricsEnabled: true,
  windowActivationDiagnosticsEnabled: false,
  supervisorPrinciples: '',
  supervisorModelSelection: null,
  projectAiModelSelection: null,
  supervisorIntervalSeconds: 30,
  trayUnreadEnabled: true,
  trayRunningEnabled: true,
  trayUsageEnabled: true,
  trayWegentUsageEnabled: true,
  browserExternalLinkTarget: 'system',
  browserLocalLinkTarget: 'wework',
  browserDownloadDirectory: null,
  browserFullControl: false,
  browserAskBeforeDownload: false,
  appshotsPlaySound: true,
  appshotsShortcut: 'CommandOrControl+Shift+2',
  computerUseEnabled: false,
  popoutWindowShortcut: 'Alt+Shift+Space',
  popoutWindowProjectlessDefaultEnabled: false,
  friendlyTaskTitlesEnabled: false,
  friendlyTaskTitleModel: null,
  replyPredictionsEnabled: true,
  changeRequestStatusEnabled: true,
  quickPhrases: defaultQuickPhrases,
  localHarnesses: defaultLocalHarnessPreferences,
  cloudConnection: null,
}

export const APP_PREFERENCES_CHANGED_EVENT = 'wework:app-preferences-changed'

const supportedLanguagePreferences = new Set<AppLanguagePreference>(['system', 'zh-CN', 'en'])
const supportedAppearanceModes = new Set<AppearanceModePreference>(['light', 'dark', 'system'])
const supportedBrowserLinkTargets = new Set<BrowserLinkTarget>(['system', 'wework'])
const supportedWorkbenchModes = new Set<WorkbenchMode>(['focus', 'developer'])
const supportedFixedWorkspaceTabKinds = new Set<FixedWorkspaceTabKind>([
  'task',
  'board',
  'agent',
  'auxiliary',
  'smart_app',
])

function normalizeFixedWorkspaceTabs(value: unknown): FixedWorkspaceTabPreference[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const record = item as Partial<FixedWorkspaceTabPreference>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const kind =
      typeof record.kind === 'string' &&
      supportedFixedWorkspaceTabKinds.has(record.kind as FixedWorkspaceTabKind)
        ? (record.kind as FixedWorkspaceTabKind)
        : null
    const installationId =
      typeof record.installationId === 'string' ? record.installationId.trim() : ''
    const contentRoute = typeof record.contentRoute === 'string' ? record.contentRoute.trim() : ''
    const windowLabel =
      typeof record.windowLabel === 'string' &&
      /^workspace-[a-zA-Z0-9_-]+$/.test(record.windowLabel.trim())
        ? record.windowLabel.trim()
        : ''
    if (
      !id ||
      ids.has(id) ||
      !kind ||
      isRetiredWorkspaceTabRoute(contentRoute) ||
      (kind === 'smart_app' && !installationId) ||
      (kind === 'auxiliary' && !contentRoute)
    ) {
      return []
    }
    ids.add(id)
    const title = typeof record.title === 'string' ? record.title.trim() : ''
    return [
      {
        id,
        kind,
        ...(installationId && { installationId }),
        ...(title && { title }),
        ...(contentRoute && { contentRoute }),
        ...(windowLabel && { windowLabel }),
      },
    ]
  })
}

export function mergeAppPreferences(value: unknown): AppPreferences {
  if (!value || typeof value !== 'object') {
    return defaultAppPreferences
  }

  const record = value as Partial<AppPreferences>
  const storedFixedWorkspaceTabs = normalizeFixedWorkspaceTabs(record.fixedWorkspaceTabs)
  const legacyDefaultWorkspaceTab =
    typeof (record as Record<string, unknown>).defaultWorkspaceTab === 'string'
      ? String((record as Record<string, unknown>).defaultWorkspaceTab)
      : 'task'
  const fixedWorkspaceTabs = Array.isArray(record.fixedWorkspaceTabs)
    ? storedFixedWorkspaceTabs
    : defaultAppPreferences.fixedWorkspaceTabs
  return {
    workbenchMode:
      typeof record.workbenchMode === 'string' &&
      supportedWorkbenchModes.has(record.workbenchMode as WorkbenchMode)
        ? (record.workbenchMode as WorkbenchMode)
        : defaultAppPreferences.workbenchMode,
    appearanceMode:
      typeof record.appearanceMode === 'string' &&
      supportedAppearanceModes.has(record.appearanceMode as AppearanceModePreference)
        ? (record.appearanceMode as AppearanceModePreference)
        : defaultAppPreferences.appearanceMode,
    appearanceThemeSnapshot: normalizeAppearanceThemeSnapshot(record.appearanceThemeSnapshot),
    closeToTrayEnabled:
      typeof record.closeToTrayEnabled === 'boolean'
        ? record.closeToTrayEnabled
        : defaultAppPreferences.closeToTrayEnabled,
    showMainWindowOnLaunch:
      typeof record.showMainWindowOnLaunch === 'boolean'
        ? record.showMainWindowOnLaunch
        : defaultAppPreferences.showMainWindowOnLaunch,
    fixedWorkspaceTabs,
    startupWorkspaceTabId: (() => {
      if (fixedWorkspaceTabs.length === 0) return ''
      const requested =
        typeof record.startupWorkspaceTabId === 'string' ? record.startupWorkspaceTabId.trim() : ''
      if (fixedWorkspaceTabs.some(tab => tab.id === requested)) return requested
      return (
        fixedWorkspaceTabs.find(tab => tab.kind === legacyDefaultWorkspaceTab)?.id ??
        fixedWorkspaceTabs[0]?.id ??
        ''
      )
    })(),
    systemDragEnabled:
      typeof record.systemDragEnabled === 'boolean'
        ? record.systemDragEnabled
        : defaultAppPreferences.systemDragEnabled,
    preventSleepWhileTasksRunning:
      typeof record.preventSleepWhileTasksRunning === 'boolean'
        ? record.preventSleepWhileTasksRunning
        : defaultAppPreferences.preventSleepWhileTasksRunning,
    closeToTrayHintSeen:
      typeof record.closeToTrayHintSeen === 'boolean'
        ? record.closeToTrayHintSeen
        : defaultAppPreferences.closeToTrayHintSeen,
    language:
      typeof record.language === 'string' &&
      supportedLanguagePreferences.has(record.language as AppLanguagePreference)
        ? (record.language as AppLanguagePreference)
        : defaultAppPreferences.language,
    terminalContextInjectionEnabled:
      typeof record.terminalContextInjectionEnabled === 'boolean'
        ? record.terminalContextInjectionEnabled
        : defaultAppPreferences.terminalContextInjectionEnabled,
    contextCompactionThreshold:
      typeof record.contextCompactionThreshold === 'number' &&
      Number.isFinite(record.contextCompactionThreshold)
        ? clampContextCompactionThreshold(record.contextCompactionThreshold)
        : defaultAppPreferences.contextCompactionThreshold,
    experimentalFeaturesEnabled:
      typeof record.experimentalFeaturesEnabled === 'boolean'
        ? record.experimentalFeaturesEnabled
        : defaultAppPreferences.experimentalFeaturesEnabled,
    collaborationExperienceEnabled: record.collaborationExperienceEnabled === true,
    persistentModeEnabled: record.persistentModeEnabled === true,
    localCodexSubscriptionEnabled:
      typeof record.localCodexSubscriptionEnabled === 'boolean'
        ? record.localCodexSubscriptionEnabled
        : defaultAppPreferences.localCodexSubscriptionEnabled,
    telemetryConsentAsked:
      typeof record.telemetryConsentAsked === 'boolean'
        ? record.telemetryConsentAsked
        : defaultAppPreferences.telemetryConsentAsked,
    detailedTelemetryEnabled: record.detailedTelemetryEnabled === true,
    telemetryEnabled:
      typeof record.telemetryEnabled === 'boolean'
        ? record.telemetryEnabled
        : defaultAppPreferences.telemetryEnabled,
    telemetryConsentRevision:
      typeof record.telemetryConsentRevision === 'number' &&
      Number.isSafeInteger(record.telemetryConsentRevision) &&
      record.telemetryConsentRevision >= 0
        ? record.telemetryConsentRevision
        : 0,
    performanceRecordingEnabled:
      typeof record.performanceRecordingEnabled === 'boolean'
        ? record.performanceRecordingEnabled
        : defaultAppPreferences.performanceRecordingEnabled,
    runtimeTokenMetricsEnabled:
      typeof record.runtimeTokenMetricsEnabled === 'boolean'
        ? record.runtimeTokenMetricsEnabled
        : defaultAppPreferences.runtimeTokenMetricsEnabled,
    windowActivationDiagnosticsEnabled: record.windowActivationDiagnosticsEnabled === true,
    supervisorPrinciples:
      typeof record.supervisorPrinciples === 'string'
        ? record.supervisorPrinciples
        : defaultAppPreferences.supervisorPrinciples,
    supervisorModelSelection: normalizeModelSelection(record.supervisorModelSelection),
    projectAiModelSelection: normalizeModelSelection(record.projectAiModelSelection),
    supervisorIntervalSeconds: [10, 30, 60, 300].includes(record.supervisorIntervalSeconds ?? 0)
      ? (record.supervisorIntervalSeconds as number)
      : defaultAppPreferences.supervisorIntervalSeconds,
    trayUnreadEnabled:
      typeof record.trayUnreadEnabled === 'boolean'
        ? record.trayUnreadEnabled
        : defaultAppPreferences.trayUnreadEnabled,
    trayRunningEnabled:
      typeof record.trayRunningEnabled === 'boolean'
        ? record.trayRunningEnabled
        : defaultAppPreferences.trayRunningEnabled,
    trayUsageEnabled:
      typeof record.trayUsageEnabled === 'boolean'
        ? record.trayUsageEnabled
        : defaultAppPreferences.trayUsageEnabled,
    trayWegentUsageEnabled:
      typeof record.trayWegentUsageEnabled === 'boolean'
        ? record.trayWegentUsageEnabled
        : defaultAppPreferences.trayWegentUsageEnabled,
    browserExternalLinkTarget:
      typeof record.browserExternalLinkTarget === 'string' &&
      supportedBrowserLinkTargets.has(record.browserExternalLinkTarget as BrowserLinkTarget)
        ? (record.browserExternalLinkTarget as BrowserLinkTarget)
        : defaultAppPreferences.browserExternalLinkTarget,
    browserLocalLinkTarget:
      typeof record.browserLocalLinkTarget === 'string' &&
      supportedBrowserLinkTargets.has(record.browserLocalLinkTarget as BrowserLinkTarget)
        ? (record.browserLocalLinkTarget as BrowserLinkTarget)
        : defaultAppPreferences.browserLocalLinkTarget,
    browserDownloadDirectory:
      typeof record.browserDownloadDirectory === 'string' && record.browserDownloadDirectory.trim()
        ? record.browserDownloadDirectory.trim()
        : defaultAppPreferences.browserDownloadDirectory,
    browserFullControl: record.browserFullControl === true,
    browserAskBeforeDownload:
      typeof record.browserAskBeforeDownload === 'boolean'
        ? record.browserAskBeforeDownload
        : defaultAppPreferences.browserAskBeforeDownload,
    appshotsPlaySound:
      typeof record.appshotsPlaySound === 'boolean'
        ? record.appshotsPlaySound
        : defaultAppPreferences.appshotsPlaySound,
    appshotsShortcut:
      typeof record.appshotsShortcut === 'string' && record.appshotsShortcut.trim()
        ? record.appshotsShortcut.trim()
        : Object.prototype.hasOwnProperty.call(record, 'appshotsShortcut')
          ? null
          : defaultAppPreferences.appshotsShortcut,
    computerUseEnabled:
      typeof record.computerUseEnabled === 'boolean'
        ? record.computerUseEnabled
        : defaultAppPreferences.computerUseEnabled,
    popoutWindowShortcut:
      typeof record.popoutWindowShortcut === 'string' && record.popoutWindowShortcut.trim()
        ? record.popoutWindowShortcut.trim()
        : Object.prototype.hasOwnProperty.call(record, 'popoutWindowShortcut')
          ? null
          : defaultAppPreferences.popoutWindowShortcut,
    popoutWindowProjectlessDefaultEnabled:
      typeof record.popoutWindowProjectlessDefaultEnabled === 'boolean'
        ? record.popoutWindowProjectlessDefaultEnabled
        : defaultAppPreferences.popoutWindowProjectlessDefaultEnabled,
    friendlyTaskTitlesEnabled:
      typeof record.friendlyTaskTitlesEnabled === 'boolean'
        ? record.friendlyTaskTitlesEnabled
        : defaultAppPreferences.friendlyTaskTitlesEnabled,
    friendlyTaskTitleModel: normalizeFriendlyTaskTitleModel(record.friendlyTaskTitleModel),
    replyPredictionsEnabled:
      typeof record.replyPredictionsEnabled === 'boolean'
        ? record.replyPredictionsEnabled
        : defaultAppPreferences.replyPredictionsEnabled,
    changeRequestStatusEnabled:
      typeof record.changeRequestStatusEnabled === 'boolean'
        ? record.changeRequestStatusEnabled
        : defaultAppPreferences.changeRequestStatusEnabled,
    quickPhrases: Array.isArray(record.quickPhrases)
      ? record.quickPhrases
          .flatMap(item => normalizeQuickPhrase(item))
          .filter(item => !isExpiredQuickPhraseStash(item))
      : defaultAppPreferences.quickPhrases,
    localHarnesses: normalizeLocalHarnessPreferences(record.localHarnesses),
    cloudConnection:
      record.cloudConnection &&
      typeof record.cloudConnection === 'object' &&
      !Array.isArray(record.cloudConnection)
        ? { ...record.cloudConnection }
        : null,
  }
}

function normalizeModelSelection(value: unknown): ModelSelectionConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Partial<ModelSelectionConfig>
  const modelName = typeof record.modelName === 'string' ? record.modelName.trim() : ''
  if (!modelName) return null
  const modelType =
    record.modelType === 'public' ||
    record.modelType === 'user' ||
    record.modelType === 'group' ||
    record.modelType === 'runtime'
      ? record.modelType
      : null
  const options =
    record.options && typeof record.options === 'object' && !Array.isArray(record.options)
      ? Object.fromEntries(
          Object.entries(record.options).flatMap(([key, option]) =>
            typeof option === 'string' ? [[key, option]] : []
          )
        )
      : undefined
  return {
    modelName,
    modelType,
    ...(options ? { options } : {}),
  }
}

function normalizeFriendlyTaskTitleModel(value: unknown): FriendlyTaskTitleModelConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Partial<FriendlyTaskTitleModelConfig>
  const modelName = typeof record.modelName === 'string' ? record.modelName.trim() : ''
  const executionModelId =
    typeof record.executionModelId === 'string' ? record.executionModelId.trim() : ''
  if (!modelName || !executionModelId) return null
  const modelType =
    record.modelType === 'public' ||
    record.modelType === 'user' ||
    record.modelType === 'group' ||
    record.modelType === 'runtime'
      ? record.modelType
      : null
  const executionModelType =
    record.executionModelType === 'public' ||
    record.executionModelType === 'user' ||
    record.executionModelType === 'group' ||
    record.executionModelType === 'runtime'
      ? record.executionModelType
      : null
  const options =
    record.options && typeof record.options === 'object' && !Array.isArray(record.options)
      ? Object.fromEntries(
          Object.entries(record.options).flatMap(([key, option]) =>
            typeof option === 'string' ? [[key, option]] : []
          )
        )
      : undefined
  return {
    modelName,
    modelType,
    executionModelId,
    executionModelType,
    ...(options ? { options } : {}),
  }
}

function normalizeQuickPhrase(value: unknown): QuickPhraseEntry[] {
  if (!value || typeof value !== 'object') return []
  const record = value as Partial<QuickPhraseEntry>
  const id = typeof record.id === 'string' ? record.id : ''
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  if (!id || !title) return []

  const createdAt = record.createdAt
  const identity = {
    id,
    title,
    ...(typeof createdAt === 'number' && Number.isFinite(createdAt) && { createdAt }),
  }
  if (record.steps !== undefined) {
    if (!Array.isArray(record.steps)) return []
    const [first, ...rest] = record.steps.map(normalizeQuickPhraseStep)
    if (!first || !rest.every(step => step !== null)) return []
    return [{ ...identity, steps: [first, ...rest] }]
  }

  const step = normalizeQuickPhraseStep(value)
  return step ? [{ ...identity, ...step }] : []
}

export function emitAppPreferencesChanged(preferences: AppPreferences) {
  window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, { detail: preferences }))
}

export function getAppPreferences(): Promise<AppPreferences> {
  return readAppPreferences()
}

export function getCloudLoginPreferences(): Promise<AppPreferences> {
  return readAppPreferences({ restoreCloudLogin: true })
}

export function getReadableAppPreferences(): Promise<AppPreferences> {
  return readAppPreferences({ requireReadable: true })
}

async function readAppPreferences(
  options?: { requireReadable: true } | { restoreCloudLogin: true }
): Promise<AppPreferences> {
  if (typeof window === 'undefined') {
    return defaultAppPreferences
  }
  return mergeAppPreferences(
    await invokeDesktopHost<Record<string, unknown>>('preferences.get', options)
  )
}

export async function updateAppPreferences(
  patch: AppPreferencesPatch,
  expectedTelemetryConsentRevision?: number
): Promise<AppPreferences> {
  if (typeof window === 'undefined') {
    const preferences = mergeAppPreferences({ ...defaultAppPreferences, ...patch })
    return preferences
  }
  const preferences = mergeAppPreferences(
    await invokeDesktopHost<Record<string, unknown>>('preferences.update', {
      patch,
      ...(expectedTelemetryConsentRevision !== undefined
        ? { expectedTelemetryConsentRevision }
        : {}),
    })
  )
  emitAppPreferencesChanged(preferences)
  return preferences
}
