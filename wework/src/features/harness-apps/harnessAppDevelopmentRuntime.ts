import {
  harnessAppsApi,
  type HarnessAppInstallation,
  UnconfirmedSmartAppStart,
} from '@/api/local/harnessApps'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  harnessAppDecisionScope,
  registerHarnessAppTab,
  unregisterHarnessAppTab,
} from './harnessAppTabs'
import { registerAdditionalHarnessAppModels } from './harnessAppModelRoutes'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

type LocalHarnessModelApi = NonNullable<WorkbenchServices['localHarnessModelApi']>
type LocalDecisionRouterApi = NonNullable<WorkbenchServices['localDecisionRouterApi']>

interface StartHarnessAppDevelopmentRuntimeInput {
  installationId: string
  viewId: string
  isCurrent(): boolean
  reload: boolean
  notFoundMessage: string
  modelOptions: LocalHarnessModelOption[]
  localHarnessModelApi?: LocalHarnessModelApi
  localDecisionRouterApi?: LocalDecisionRouterApi
  missingWebUrlMessage: string
}

async function stopPreviewRuntime(
  installationId: string,
  localHarnessModelApi?: LocalHarnessModelApi,
  localDecisionRouterApi?: LocalDecisionRouterApi
): Promise<void> {
  await harnessAppsApi.stop(installationId)
  unregisterHarnessAppTab(installationId)
  await releaseHarnessAppRoutes(installationId, localHarnessModelApi, localDecisionRouterApi)
}

export function stopHarnessAppDevelopmentRuntime(
  installationId: string,
  localHarnessModelApi?: LocalHarnessModelApi,
  localDecisionRouterApi?: LocalDecisionRouterApi
) {
  return runHarnessAppRuntimeOperation(installationId, () =>
    stopPreviewRuntime(installationId, localHarnessModelApi, localDecisionRouterApi)
  )
}

export async function startHarnessAppDevelopmentRuntime({
  installationId,
  viewId,
  isCurrent,
  reload,
  notFoundMessage,
  modelOptions,
  localHarnessModelApi,
  localDecisionRouterApi,
  missingWebUrlMessage,
}: StartHarnessAppDevelopmentRuntimeInput): Promise<HarnessAppInstallation | null> {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    if (!isCurrent()) return null
    // A different window can start or stop the installation while we wait.
    const [installation] = await harnessAppsApi.list(installationId)
    if (!installation) throw new Error(notFoundMessage)
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    if (!isCurrent()) return null
    const exclusive = await update('retain-preview', installationId, viewId)
    if (!isCurrent()) return null
    if (installation.state === 'running' && installation.webUrl) {
      // Reload the page, not the shared process, while another view uses it.
      if (!reload || !exclusive) {
        registerHarnessAppTab(installation)
        return installation
      }
      await stopPreviewRuntime(installationId, localHarnessModelApi, localDecisionRouterApi)
      if (!isCurrent()) return null
    }

    const model =
      modelOptions.find(option => option.key === installation.modelKey) ?? modelOptions[0] ?? null
    const decisionGranted = installation.grantedCapabilities?.decisionModel === true
    let launch: Awaited<ReturnType<LocalHarnessModelApi['resolveLaunch']>> | null = null
    const additionalProxyTokens: string[] = []
    let decisionLaunch: Awaited<ReturnType<LocalDecisionRouterApi['resolveLaunch']>> | null = null
    let started = false
    try {
      if (decisionGranted && !localDecisionRouterApi) {
        throw new Error('The Wework decision router is unavailable')
      }
      launch =
        model && localHarnessModelApi
          ? await localHarnessModelApi.resolveLaunch('opencode', model)
          : null
      const additionalModels =
        launch && model && localHarnessModelApi
          ? await registerAdditionalHarnessAppModels(
              model,
              modelOptions,
              localHarnessModelApi,
              token => additionalProxyTokens.push(token)
            )
          : []
      // Register the decision route before the app starts, so a failure here
      // never leaves the Smart App with a half-configured router.
      decisionLaunch =
        decisionGranted && localDecisionRouterApi
          ? await localDecisionRouterApi.resolveLaunch(harnessAppDecisionScope(installation.id))
          : null
      const running = await harnessAppsApi.start({
        installationId: installation.id,
        proxyToken: launch?.proxyToken,
        additionalProxyTokens,
        decisionToken: decisionLaunch?.token,
        modelBaseUrl: launch?.baseUrl ?? null,
        ...(additionalModels.length ? { additionalModels } : {}),
        contextBaseUrl: launch?.context?.baseUrl ?? null,
        contextToken: launch?.context?.token ?? null,
        decisionBaseUrl: decisionLaunch?.baseUrl ?? null,
        decisionProtocolVersion: decisionLaunch?.protocolVersion ?? null,
      })
      started = true
      if (!running.webUrl) throw new Error(missingWebUrlMessage)
      registerHarnessAppTab(running)
      return running
    } catch (error) {
      if (error instanceof UnconfirmedSmartAppStart) throw error
      if (started) {
        await harnessAppsApi.stop(installation.id)
        unregisterHarnessAppTab(installation.id)
      }
      await releaseHarnessAppRoutes(installation.id, localHarnessModelApi, localDecisionRouterApi, {
        proxyToken: launch?.proxyToken,
        additionalProxyTokens,
        contextToken: launch?.context?.token,
        decisionToken: decisionLaunch?.token,
      })
      throw error
    }
  })
}
