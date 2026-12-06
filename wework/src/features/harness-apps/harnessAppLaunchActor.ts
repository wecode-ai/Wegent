import { harnessAppsApi } from '@/api/local/harnessApps'
import {
  beginHarnessAppLaunch,
  completeHarnessAppLaunch,
  failHarnessAppLaunch,
} from '@/features/harness-apps/harnessAppLaunchState'
import {
  harnessAppDecisionScope,
  harnessAppKey,
  resolveRunningHarnessAppInstallation,
  storeHarnessAppAdditionalProxyTokens,
  storeHarnessAppContextToken,
  storeHarnessAppDecisionToken,
  storeHarnessAppProxyToken,
  unregisterHarnessAppTab,
} from '@/features/harness-apps/harnessAppTabs'
import { registerAdditionalHarnessAppModels } from '@/features/harness-apps/harnessAppModelRoutes'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { listLocalHarnessModelOptions } from '@/features/local-harness/localHarnessModels'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import type { useTranslation } from '@/hooks/useTranslation'
import { getSmartAppErrorMessage } from '@/lib/smart-app-error-message'
import { observeHarnessAppLaunchCatalog } from '@/e2e/harness-app-launch-diagnostics'

interface LaunchLifetime {
  closed: boolean
}
const launches = new Map<string, LaunchLifetime>()
export interface HarnessAppLaunchRequest {
  installationId: string
}
interface LaunchInput extends HarnessAppLaunchRequest {
  services: WorkbenchContextValue['services']
  projectChat: Pick<WorkbenchContextValue['projectChat'], 'isModelCatalogReady'>
  modelOptions: ReturnType<typeof listLocalHarnessModelOptions>
  t: ReturnType<typeof useTranslation>['t']
}
/** The actual retained tab owns accepted launches and their route cleanup. */
export function createHarnessAppLaunchActor() {
  let current: LaunchInput | undefined
  let activeLifetime: LaunchLifetime = { closed: false }
  let releaseDiagnostics: (() => void) | undefined
  let prior: LaunchInput | undefined
  const run = () => {
    if (!current || activeLifetime.closed) return
    const lifetime = activeLifetime
    const { installationId, services, projectChat, t } = current
    const existingLaunch = launches.get(installationId)
    if (existingLaunch && !existingLaunch.closed) return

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

    launches.set(installationId, lifetime)
    void runHarnessAppRuntimeOperation(installationId, async () => {
      if (lifetime.closed) return
      const installations = await harnessAppsApi.list()
      const installation = installations.find(item => item.id === installationId)
      if (lifetime.closed) return
      if (!installation) {
        unregisterHarnessAppTab(installationId)
        if (registered) beginHarnessAppLaunch(installationId, retry)
        failHarnessAppLaunch(installationId, t('workbench.smart_apps_deep_link_unavailable'))
        return
      }
      if (installation.state === 'running' && installation.webUrl) {
        completeHarnessAppLaunch(installation)
        notifyHarnessAppInstallationsChanged({
          type: 'updated',
          installationId,
          installation,
        })
        return
      }
      // A reopen can wait behind old route cleanup while its catalog loads.
      // Select once from committed state; later refreshes cannot mix providers.
      const launchModelOptions = current!.modelOptions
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

      const decisionApi = services.localDecisionRouterApi
      const decisionGranted = installation.grantedCapabilities?.decisionModel === true
      let proxyToken: string | null = null
      const additionalProxyTokens: string[] = []
      let contextToken: string | null = null
      let decisionToken: string | null = null
      let started = false
      let stage = 'default-model-route'
      const assertOpen = () => {
        if (lifetime.closed) throw new Error('Smart app tab closed during launch')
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
          modelBaseUrl: launch.baseUrl,
          ...(additionalModels.length ? { additionalModels } : {}),
          contextBaseUrl: launch.context?.baseUrl ?? null,
          contextToken: launch.context?.token ?? null,
          decisionBaseUrl: decision?.baseUrl ?? null,
          decisionProtocolVersion: decision?.protocolVersion ?? null,
        })
        started = true
        // The tab can close while the runtime is starting; stop and release
        // through the normal failure path instead of leaking the new routes.
        assertOpen()
        if (!running.webUrl) {
          throw new Error(t('workbench.smart_apps_missing_web_url', '智能工作台没有返回可用地址'))
        }
        stage = 'store-default-proxy-token'
        await storeHarnessAppProxyToken(installationId, launch.proxyToken)
        assertOpen()
        if (additionalProxyTokens.length) {
          stage = 'store-additional-proxy-tokens'
          await storeHarnessAppAdditionalProxyTokens(installationId, additionalProxyTokens)
          assertOpen()
        }
        if (contextToken) {
          stage = 'store-context-token'
          await storeHarnessAppContextToken(installationId, contextToken)
          assertOpen()
        }
        if (decisionToken) {
          stage = 'store-decision-token'
          await storeHarnessAppDecisionToken(installationId, decisionToken)
          assertOpen()
        }
        stage = 'register-tab'
        completeHarnessAppLaunch(running)
        notifyHarnessAppInstallationsChanged({
          type: 'updated',
          installationId,
          installation: running,
        })
      } catch (error) {
        console.warn(
          `[Wework] Smart app launch diagnostic ${JSON.stringify({
            installationId,
            stage,
            started,
            errorName: error instanceof Error ? error.name : 'unknown',
          })}`
        )
        if (started) {
          await harnessAppsApi.stop(installationId).catch(() => undefined)
          unregisterHarnessAppTab(installationId)
        }
        await releaseHarnessAppRoutes(installationId, modelApi, decisionApi, {
          proxyToken,
          additionalProxyTokens,
          contextToken,
          decisionToken,
        })
        if (!lifetime.closed) {
          failHarnessAppLaunch(
            installationId,
            getSmartAppErrorMessage(
              error,
              t('workbench.smart_apps_launch_failed', '智能工作台启动失败'),
              t
            )
          )
        }
      }
    })
      .catch(error => {
        if (!lifetime.closed) {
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
        if (launches.get(installationId) === lifetime) launches.delete(installationId)
      })
  }
  const dispose = () => {
    activeLifetime.closed = true
    releaseDiagnostics?.()
    releaseDiagnostics = undefined
    current = undefined
    prior = undefined
  }
  return {
    observe(input: LaunchInput | null) {
      if (!input) {
        dispose()
        return
      }
      if (current?.installationId !== input.installationId || activeLifetime.closed) {
        dispose()
        activeLifetime = { closed: false }
      }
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
            input.installationId,
            input.modelOptions.map(option => option.label)
          )
      }
      current = input
      prior = input
      if (changed) run()
    },
    dispose,
  }
}
