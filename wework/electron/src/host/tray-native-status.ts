import { findElectronTrayUsageService, type ElectronTrayUsageDisplay } from '../providers/index.js'
import type { PreferencesStore } from './preferences-store.js'
import type { TrayNativeStatus } from './tray-manager.js'

const REFRESH_INTERVAL_MS = 60_000

interface RuntimeRunningCountResponse {
  runningCount?: unknown
}

interface BackendQuotaResponse {
  data?: {
    remaining?: unknown
    quota_source?: unknown
  } | null
  quota_source?: unknown
}

type RefreshScope = 'running' | 'all'

export interface TrayNativeStatusDependencies {
  preferences: PreferencesStore
  requestExecutor: <Result>(method: string, params?: Record<string, unknown>) => Promise<Result>
  apply: (status: TrayNativeStatus) => void
  /**
   * The subscription state captured when the executor environment was built at
   * app startup. The stored preference can change before the user restarts, so
   * polling must also wait for an executor that was actually launched with the
   * subscription enabled; otherwise every refresh issues Codex IPC calls that
   * are guaranteed to fail until the relaunch happens.
   */
  codexSubscriptionActiveAtStartup: boolean
  logError?: (message: string, error: unknown) => void
}

export class TrayNativeStatusController {
  private interval: NodeJS.Timeout | null = null
  private refreshPromise: Promise<void> | null = null
  private pendingRefresh: RefreshScope | null = null
  private providerQuota: unknown = null
  private wegentQuota: BackendQuotaResponse | null = null

  constructor(private readonly dependencies: TrayNativeStatusDependencies) {}

  start(): void {
    if (this.interval) return
    void this.refresh()
    this.interval = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS)
    this.interval.unref()
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval)
    this.interval = null
  }

  refresh(): Promise<void> {
    return this.requestRefresh('all')
  }

  handleExecutorEvent(event: string): void {
    if (
      event === 'response.created' ||
      event === 'response.completed' ||
      event === 'response.failed' ||
      event === 'response.incomplete'
    ) {
      void this.requestRefresh('running')
    }
  }

  private requestRefresh(scope: RefreshScope): Promise<void> {
    if (this.pendingRefresh !== 'all') this.pendingRefresh = scope
    this.refreshPromise ??= this.runRefreshes()
    return this.refreshPromise
  }

  private async runRefreshes(): Promise<void> {
    try {
      while (this.pendingRefresh) {
        const scope = this.pendingRefresh
        this.pendingRefresh = null
        await this.refreshNow(scope)
      }
    } finally {
      this.refreshPromise = null
    }
  }

  private async refreshNow(scope: RefreshScope): Promise<void> {
    const preferences = await this.dependencies.preferences.read()
    const language = normalizedLanguage(preferences.language)
    const showRunningStatus = preferences.trayRunningEnabled !== false
    // Match the executor environment injection in main.ts: an absent field
    // falls back to enabled, while a present field must be exactly `true`.
    const codexSubscriptionEnabled = Object.prototype.hasOwnProperty.call(
      preferences,
      'localCodexSubscriptionEnabled'
    )
      ? preferences.localCodexSubscriptionEnabled === true
      : true
    const showProviderQuota =
      preferences.trayUsageEnabled !== false &&
      codexSubscriptionEnabled &&
      this.dependencies.codexSubscriptionActiveAtStartup
    const showWegentQuota = preferences.trayWegentUsageEnabled !== false
    const trayUsageService = findElectronTrayUsageService()
    const [running, providerQuota, wegent] = await Promise.all([
      showRunningStatus
        ? this.read<RuntimeRunningCountResponse>('runtime.tasks.running_count')
        : null,
      scope === 'all' && showProviderQuota && trayUsageService
        ? trayUsageService.readUsage((method, params) => this.read(method, params))
        : null,
      scope === 'all' && showWegentQuota
        ? this.read<BackendQuotaResponse>('executor.backend.quota')
        : null,
    ])
    if (scope === 'all') {
      this.providerQuota = providerQuota
      this.wegentQuota = wegent
    }
    const runningCount =
      typeof running?.runningCount === 'number' &&
      Number.isInteger(running.runningCount) &&
      running.runningCount > 0
        ? running.runningCount
        : 0
    const providerDisplay =
      showProviderQuota && trayUsageService
        ? trayUsageService.formatUsage(this.providerQuota, language)
        : null
    const wegentDisplay = showWegentQuota ? formatBackendQuota(this.wegentQuota, language) : null
    const tooltip = [
      runningCount > 0
        ? language === 'en'
          ? `${runningCount} task${runningCount === 1 ? '' : 's'} running`
          : `${runningCount} 个任务运行中`
        : null,
      providerDisplay?.tooltip ?? null,
      wegentDisplay?.tooltip ?? null,
    ]
      .filter((value): value is string => Boolean(value))
      .join('\n')
    this.dependencies.apply({
      usageTitle: buildUsageTitle(providerDisplay, wegentDisplay?.title ?? null),
      usageTooltip: tooltip || null,
      runningCount,
      showRunningStatus,
    })
  }

  private async read<Result>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<Result | null> {
    try {
      return params
        ? await this.dependencies.requestExecutor<Result>(method, params)
        : await this.dependencies.requestExecutor<Result>(method)
    } catch (error) {
      this.dependencies.logError?.(`[tray] failed to refresh ${method}`, error)
      return null
    }
  }
}

function normalizedLanguage(value: unknown): 'en' | 'zh-CN' {
  return typeof value === 'string' && value.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
}

function quotaSource(value: unknown): string {
  if (typeof value !== 'string') return 'Quota'
  return (
    value
      .match(/[A-Za-z]/g)
      ?.join('')
      .slice(0, 5) || 'Quota'
  )
}

function formatBackendQuota(
  response: BackendQuotaResponse | null,
  language: 'en' | 'zh-CN'
): { title: string; tooltip: string } | null {
  const data = response?.data
  if (!data || typeof data.remaining !== 'number' || !Number.isFinite(data.remaining)) return null
  const source = quotaSource(response.quota_source ?? data.quota_source)
  const remaining = data.remaining.toLocaleString(language === 'en' ? 'en-US' : 'zh-CN', {
    maximumFractionDigits: 2,
  })
  return {
    title: `${source} ${remaining}`,
    tooltip:
      language === 'en'
        ? `${source} quota\nRemaining ${remaining} Yuan`
        : `${source}额度\n剩余 ${remaining} 元`,
  }
}

function buildUsageTitle(
  provider: ElectronTrayUsageDisplay | null,
  wegent: string | null
): string | null {
  if (!provider) return wegent
  if (!wegent) return provider.title
  return `${provider.compactTitle}\n${wegent}`
}
