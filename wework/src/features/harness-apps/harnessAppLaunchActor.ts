import {
  harnessAppsApi,
  hostOwnsStartRoutes,
  UnconfirmedSmartAppStart,
} from '@/api/local/harnessApps'
import {
  beginHarnessAppLaunch,
  completeHarnessAppLaunch,
  failHarnessAppLaunch,
  getHarnessAppTabState,
} from '@/features/harness-apps/harnessAppLaunchState'
import {
  harnessAppDecisionScope,
  harnessAppKey,
  resolveRunningHarnessAppInstallation,
  unregisterHarnessAppTab,
} from '@/features/harness-apps/harnessAppTabs'
import { registerAdditionalHarnessAppModels } from '@/features/harness-apps/harnessAppModelRoutes'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'
import { mountedHarnessAppTabId } from './synchronizeHarnessAppTabs'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { listLocalHarnessModelOptions } from '@/features/local-harness/localHarnessModels'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import type { useTranslation } from '@/hooks/useTranslation'
import { getSmartAppErrorMessage } from '@/lib/smart-app-error-message'
import { observeHarnessAppLaunchCatalog } from '@/e2e/harness-app-launch-diagnostics'

export interface HarnessAppLaunchRequest {
  observe(input: LaunchInput): void
}
interface LaunchInput {
  services: WorkbenchContextValue['services']
  projectChat: Pick<WorkbenchContextValue['projectChat'], 'isModelCatalogReady'>
  modelOptions: ReturnType<typeof listLocalHarnessModelOptions>
  t: ReturnType<typeof useTranslation>['t']
}

/** One retained launch per installation, independent of which tab supplies the catalog. */
export function createHarnessAppLaunchActor(installationId: string) {
  let current: LaunchInput | undefined
  let closed = false
  let pending = false
  const stopped = () => closed || getHarnessAppTabState(installationId).launch?.status === 'stopped'
  let releaseDiagnostics: (() => void) | undefined
  const run = () => {
    if (!current || stopped() || pending) return
    const { services, projectChat, t, modelOptions } = current

    const retry = () => run()
    const modelApi = services.localHarnessModelApi
    const registered = resolveRunningHarnessAppInstallation(harnessAppKey(installationId))
    if (!modelApi) {
      if (registered) return
      beginHarnessAppLaunch(installationId, retry)
      failHarnessAppLaunch(installationId, t('workbench.smart_apps_model_proxy_unavailable'))
      return
    }
    if (!projectChat.isModelCatalogReady) return
    if (!registered) beginHarnessAppLaunch(installationId, retry)

    pending = true
    void runHarnessAppRuntimeOperation(installationId, async () => {
      if (stopped()) return
      const [installation] = await harnessAppsApi.list(installationId)
      if (stopped()) return
      if (!installation) {
        unregisterHarnessAppTab(installationId)
        if (registered) beginHarnessAppLaunch(installationId, retry)
        failHarnessAppLaunch(installationId, t('workbench.smart_apps_deep_link_unavailable'))
        return
      }
      // A preview may start before an old tab receives its stop notification.
      // Reclaim the runtime before publishing a new URL, including on resume.
      const windowState = window.weworkElectronLifecycle?.smartAppWindow
      if (installation.state === 'running' && installation.webUrl) {
        if (
          registered?.webUrl !== installation.webUrl &&
          windowState &&
          !(await windowState('retain', installationId, mountedHarnessAppTabId(installationId)))
        )
          return
        if (stopped()) return
        completeHarnessAppLaunch(installation)
        notifyHarnessAppInstallationsChanged({
          type: 'updated',
          installationId,
          installation,
        })
        return
      }
      // A sibling may still be loading its catalog when the first tab closes.
      // Use only a ready catalog for the already accepted launch.
      const launchModelOptions = current?.projectChat.isModelCatalogReady
        ? current.modelOptions
        : modelOptions
      const model = launchModelOptions.find(option => option.key === installation.modelKey)
      unregisterHarnessAppTab(installationId)
      if (registered) beginHarnessAppLaunch(installationId, retry)
      if (!model) {
        failHarnessAppLaunch(
          installationId,
          t('workbench.smart_apps_model_unavailable', '智能工作台配置的模型不可用')
        )
        return
      }
      const ownership = await windowState?.(
        'retain',
        installationId,
        mountedHarnessAppTabId(installationId)
      )
      if (stopped() || (windowState && !ownership)) return

      const decisionApi = services.localDecisionRouterApi
      const decisionGranted = installation.grantedCapabilities?.decisionModel === true
      let proxyToken: string | null = null
      const additionalProxyTokens: string[] = []
      let contextToken: string | null = null
      let decisionToken: string | null = null
      let started = false
      let abandon = false
      let stage = 'default-model-route'
      const assertOpen = () => {
        if (closed) throw new Error('Smart app closed during launch')
      }
      try {
        const launch = await modelApi.resolveLaunch('opencode', model)
        if (!launch) {
          throw new Error(
            t('workbench.smart_apps_model_proxy_unavailable', '智能工作台模型代理不可用')
          )
        }
        proxyToken = launch.proxyToken
        contextToken = launch.context?.token ?? null
        assertOpen()
        stage = 'additional-model-routes'
        const additionalModels = await registerAdditionalHarnessAppModels(
          model,
          launchModelOptions,
          modelApi,
          token => additionalProxyTokens.push(token)
        )
        assertOpen()
        let decision: { baseUrl: string; protocolVersion: number } | null = null
        if (decisionGranted) {
          stage = 'decision-route'
          if (!decisionApi) {
            throw new Error(
              t('workbench.smart_apps_decision_router_unavailable', '智能工作台决策路由不可用')
            )
          }
          // Register the decision route before starting the app; if this fails
          // the app never sees a half-configured router.
          const decisionLaunch = await decisionApi.resolveLaunch(
            harnessAppDecisionScope(installationId)
          )
          decisionToken = decisionLaunch.token
          assertOpen()
          decision = {
            baseUrl: decisionLaunch.baseUrl,
            protocolVersion: decisionLaunch.protocolVersion,
          }
        }
        stage = 'start-runtime'
        const running = await harnessAppsApi.start({
          installationId,
          proxyToken,
          additionalProxyTokens,
          decisionToken,
          modelBaseUrl: launch.baseUrl,
          ...(additionalModels.length ? { additionalModels } : {}),
          contextBaseUrl: launch.context?.baseUrl ?? null,
          contextToken,
          decisionBaseUrl: decision?.baseUrl ?? null,
          decisionProtocolVersion: decision?.protocolVersion ?? null,
        })
        started = true
        if (!running.webUrl) {
          throw new Error(t('workbench.smart_apps_missing_web_url', '智能工作台没有返回可用地址'))
        }
        if (closed) return
        stage = 'register-tab'
        completeHarnessAppLaunch(running)
        notifyHarnessAppInstallationsChanged({
          type: 'updated',
          installationId,
          installation: running,
        })
      } catch (error) {
        abandon = ownership === 'acquired' && !(error instanceof UnconfirmedSmartAppStart)
        console.warn(
          `[Wework] Smart app launch diagnostic ${JSON.stringify({
            installationId,
            stage,
            started,
            errorName: error instanceof Error ? error.name : 'unknown',
          })}`
        )
        if (hostOwnsStartRoutes(error)) throw error
        if (started) {
          await harnessAppsApi.stop(installationId, 'restart')
          unregisterHarnessAppTab(installationId)
        } else
          await releaseHarnessAppRoutes(modelApi, decisionApi, {
            proxyToken,
            additionalProxyTokens,
            contextToken,
            decisionToken,
          })
        if (!closed) {
          failHarnessAppLaunch(
            installationId,
            getSmartAppErrorMessage(
              error,
              t('workbench.smart_apps_launch_failed', '智能工作台启动失败'),
              t
            )
          )
        }
      } finally {
        // Only roll back a new claim while we still hold this launch's Web Lock.
        if (abandon && !closed) await windowState?.('abandon-launch', installationId)
      }
    })
      .catch(error => {
        if (!closed) {
          if (registered) beginHarnessAppLaunch(installationId, retry)
          failHarnessAppLaunch(
            installationId,
            getSmartAppErrorMessage(
              error,
              t('workbench.smart_apps_load_failed', '智能工作台加载失败'),
              t
            )
          )
        }
      })
      .finally(() => {
        pending = false
      })
  }
  const close = () => {
    closed = true
    releaseDiagnostics?.()
    current = undefined
  }
  return {
    dispose: close,
    observe(input: LaunchInput) {
      if (closed) return
      const prior = current
      const changed =
        !prior ||
        prior.modelOptions !== input.modelOptions ||
        prior.projectChat.isModelCatalogReady !== input.projectChat.isModelCatalogReady ||
        prior.services.localHarnessModelApi !== input.services.localHarnessModelApi ||
        prior.services.localDecisionRouterApi !== input.services.localDecisionRouterApi ||
        prior.t !== input.t
      if (!prior || prior.modelOptions !== input.modelOptions) {
        releaseDiagnostics?.()
        releaseDiagnostics = undefined
        if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true')
          releaseDiagnostics = observeHarnessAppLaunchCatalog(
            installationId,
            input.modelOptions.map(option => option.label)
          )
      }
      current = input
      if (changed) run()
    },
  }
}
