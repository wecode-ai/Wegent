import {
  harnessAppsApi,
  type HarnessAppInstallation,
  hostOwnsStartRoutes,
} from '@/api/local/harnessApps'
import { SmartAppPreviewError } from '@/lib/smart-app-error-message'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { harnessAppDecisionScope } from './harnessAppTabs'
import { registerAdditionalHarnessAppModels } from './harnessAppModelRoutes'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

type LocalHarnessModelApi = NonNullable<WorkbenchServices['localHarnessModelApi']>
type LocalDecisionRouterApi = NonNullable<WorkbenchServices['localDecisionRouterApi']>

interface StartHarnessAppDevelopmentRuntimeInput {
  installationId: string
  viewId: string
  isCurrent(): boolean
  beforeReload?: () => Promise<void>
  notFoundMessage: string
  sharedMessage: string
  modelOptions: LocalHarnessModelOption[]
  localHarnessModelApi?: LocalHarnessModelApi
  localDecisionRouterApi?: LocalDecisionRouterApi
  missingWebUrlMessage: string
}

async function retainPreview(installationId: string, viewId: string) {
  const update = window.weworkElectronLifecycle?.smartAppWindow
  if (!update) throw new Error('Smart app window tracking is unavailable')
  return update('retain-preview', installationId, viewId)
}

export async function addHarnessAppPreviewPlugin(
  { installationId, viewId }: { installationId: string; viewId: string },
  pluginSpec: string,
  assertCurrent: () => void,
  beforeStop: () => Promise<void>
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    assertCurrent()
    const exclusive = await retainPreview(installationId, viewId)
    assertCurrent()
    if (!exclusive) throw new SmartAppPreviewError('workbench.smart_app_preview_shared')
    await beforeStop()
    assertCurrent()
    await harnessAppsApi.stop(installationId, 'restart')
    assertCurrent()
    await harnessAppsApi.addPlugin(installationId, pluginSpec)
  })
}

export async function startHarnessAppDevelopmentRuntime({
  installationId,
  viewId,
  isCurrent,
  beforeReload,
  notFoundMessage,
  sharedMessage,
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
    if (!isCurrent()) return null
    const exclusive = await retainPreview(installationId, viewId)
    if (!isCurrent()) return null
    const alreadyRunning = installation.state === 'running' && installation.webUrl
    if (alreadyRunning && !beforeReload) return installation
    if (beforeReload) {
      if (alreadyRunning && !exclusive) throw new Error(sharedMessage)
      await beforeReload()
      if (!isCurrent()) return null
    }
    if (alreadyRunning) {
      await harnessAppsApi.stop(installationId, 'restart')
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
      return running
    } catch (error) {
      if (hostOwnsStartRoutes(error)) throw error
      if (started) {
        await harnessAppsApi.stop(installation.id, 'restart')
      } else
        await releaseHarnessAppRoutes(localHarnessModelApi, localDecisionRouterApi, {
          proxyToken: launch?.proxyToken,
          additionalProxyTokens,
          contextToken: launch?.context?.token,
          decisionToken: decisionLaunch?.token,
        })
      throw error
    }
  })
}
