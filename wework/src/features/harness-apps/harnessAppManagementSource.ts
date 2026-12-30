import {
  harnessAppsApi,
  isSmartAppCleanupFailure,
  type HarnessAppInstallation,
} from '@/api/local/harnessApps'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { getSmartAppErrorMessage, type SmartAppTranslate } from '@/lib/smart-app-error-message'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import { openHarnessAppTab } from './harnessAppTabs'
import { stopHarnessAppTabs } from './harnessAppLaunchState'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

export interface HarnessAppManagementOptions {
  installations: HarnessAppInstallation[]
  onBusyChange: (installationId: string | null) => void
  onError: (message: string | null) => void
  onRefresh: () => Promise<void>
}

export interface HarnessAppManagementInput extends HarnessAppManagementOptions {
  modelOptions: LocalHarnessModelOption[]
  workspaceTabs: WorkspaceTabsContextValue
  services: Pick<WorkbenchServices, 'localHarnessModelApi' | 'localDecisionRouterApi'>
  t: SmartAppTranslate
}

function sameModelOptions(first: LocalHarnessModelOption[], second: LocalHarnessModelOption[]) {
  return (
    first.length === second.length &&
    first.every((option, index) => {
      const next = second[index]!
      return (
        option.key === next.key &&
        option.label === next.label &&
        option.source === next.source &&
        option.model === next.model &&
        Object.keys(option.options).length === Object.keys(next.options).length &&
        Object.entries(option.options).every(([key, value]) => next.options[key] === value)
      )
    })
  )
}

/** One management surface owns its catalog, visible operation state and callback delivery. */
export function createHarnessAppManagementSource(initial: HarnessAppManagementInput) {
  let input = initial
  let snapshot = {
    installations: initial.installations,
    modelOptions: initial.modelOptions,
    busyInstallationId: null as string | null,
    error: null as string | null,
  }
  const listeners = new Set<() => void>()
  let generation = 0
  let deferredBusy = false
  let deferredError = false
  const emit = () => listeners.forEach(listener => listener())
  const operationCallbacks = (owner: number) => ({
    onBusyChange(id: string | null) {
      if (owner !== generation) return
      snapshot = { ...snapshot, busyInstallationId: id }
      emit()
      if (listeners.size) input.onBusyChange(id)
      else deferredBusy = true
    },
    onError(message: string | null) {
      if (owner !== generation) return
      snapshot = { ...snapshot, error: message }
      emit()
      if (listeners.size) input.onError(message)
      else deferredError = true
    },
    async onRefresh() {
      if (owner === generation) await input.onRefresh()
    },
  })
  const hasSelectedModel = (installation: HarnessAppInstallation) =>
    snapshot.modelOptions.some(option => option.key === installation.modelKey)
  const start = (installation: HarnessAppInstallation) => {
    const { workspaceTabs, t } = input
    const { onError } = operationCallbacks(generation)
    if (!hasSelectedModel(installation)) {
      onError(
        t(
          'workbench.harness_apps_model_missing',
          '此智能工作台绑定的 Wework 模型已不可用，请重新选择模型。'
        )
      )
      return
    }
    onError(null)
    // Only the launch actor can publish a URL after checking the live runtime.
    openHarnessAppTab(workspaceTabs, installation)
  }
  const open = (installation: HarnessAppInstallation) => {
    const { workspaceTabs } = input
    if (!installation.webUrl) return
    openHarnessAppTab(workspaceTabs, installation)
  }
  const stop = async (
    installation: HarnessAppInstallation,
    refresh = true,
    operation?: () => Promise<import('@/api/local/harnessApps').HarnessAppRouteTokens | undefined>
  ): Promise<boolean> => {
    const owner = generation
    const { services, t, workspaceTabs } = input
    const { onBusyChange, onError, onRefresh } = operationCallbacks(owner)
    onBusyChange(installation.id)
    onError(null)
    try {
      await runHarnessAppRuntimeOperation(installation.id, async () => {
        let retained
        try {
          retained = await operation?.()
          if (!operation) await harnessAppsApi.stop(installation.id)
        } catch (error) {
          // A stopped process cannot serve its old pages, even if route cleanup failed.
          if (
            (!operation || isSmartAppCleanupFailure(error)) &&
            (await window.weworkElectronLifecycle?.smartAppWindow?.('stopped', installation.id))
          ) {
            stopHarnessAppTabs(installation.id, workspaceTabs.closeTabs)
          }
          throw error
        }
        stopHarnessAppTabs(installation.id, workspaceTabs.closeTabs)
        await window.weworkElectronLifecycle?.smartAppWindow?.('stopped', installation.id)
        if (retained)
          await releaseHarnessAppRoutes(
            services.localHarnessModelApi,
            services.localDecisionRouterApi,
            retained
          )
      })
      if (refresh) await onRefresh()
      return true
    } catch (error) {
      onError(
        getSmartAppErrorMessage(
          error,
          t('workbench.harness_apps_stop_failed', '停止智能工作台失败。'),
          t
        )
      )
      return false
    } finally {
      onBusyChange(null)
    }
  }
  const changeModel = async (installation: HarnessAppInstallation, nextModelKey: string) => {
    const { t } = input
    const { onBusyChange, onError, onRefresh } = operationCallbacks(generation)
    if (!nextModelKey || nextModelKey === installation.modelKey) return
    if (installation.state === 'running') {
      onError(t('workbench.smart_apps_model_change_stop_first', '请先停止智能工作台，再修改模型。'))
      return
    }
    onBusyChange(installation.id)
    onError(null)
    try {
      await harnessAppsApi.update(installation.id, { modelKey: nextModelKey })
      await onRefresh()
    } catch (error) {
      onError(
        getSmartAppErrorMessage(
          error,
          t('workbench.smart_apps_model_change_failed', '修改智能工作台模型失败。'),
          t
        )
      )
    } finally {
      onBusyChange(null)
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void, next: HarnessAppManagementInput) {
      listeners.add(notify)
      const previous = input
      const scopeChanged =
        previous.services.localHarnessModelApi?.unregisterProxy !==
          next.services.localHarnessModelApi?.unregisterProxy ||
        previous.services.localHarnessModelApi?.unregisterContext !==
          next.services.localHarnessModelApi?.unregisterContext ||
        previous.services.localDecisionRouterApi?.unregister !==
          next.services.localDecisionRouterApi?.unregister
      if (scopeChanged) {
        generation += 1
        deferredBusy = snapshot.busyInstallationId !== null
        deferredError = snapshot.error !== null
        snapshot = { ...snapshot, busyInstallationId: null, error: null }
      }
      input = next
      if (deferredBusy) {
        deferredBusy = false
        input.onBusyChange(snapshot.busyInstallationId)
      }
      if (deferredError) {
        deferredError = false
        input.onError(snapshot.error)
      }
      const catalogChanged =
        snapshot.installations.length !== next.installations.length ||
        snapshot.installations.some((item, index) => item !== next.installations[index])
      const modelsChanged = !sameModelOptions(snapshot.modelOptions, next.modelOptions)
      if (scopeChanged || catalogChanged || modelsChanged) {
        snapshot = {
          ...snapshot,
          installations: next.installations,
          modelOptions: modelsChanged ? next.modelOptions : snapshot.modelOptions,
        }
        emit()
      }
      return () => {
        listeners.delete(notify)
      }
    },
    changeModel,
    hasSelectedModel,
    open,
    start,
    stop,
  }
}
