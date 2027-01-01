import {
  findRuntimeProvider,
  resolveRuntimeProviderExtension,
  type RuntimeProviderId,
} from '@/providers'
import { formatOperationError } from '@/lib/operation-error'
import type { DesktopWorkbenchMainProps } from './desktopWorkbenchMainHelpers'
import type { LocalHarnessDescriptor } from '@/lib/local-terminal'
import { useLocalHarnessResume } from './useLocalHarnessResume'
import { useCallback, useMemo } from 'react'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import {
  closeLocalTerminal,
  resolveLocalHarnessPluginRoots,
  resumeLocalHarness,
  type LocalHarnessPluginLocation,
} from '@/lib/local-terminal'
import {
  buildLocalHarnessLaunchArgs,
  localHarnessLabel,
  localHarnessPluginRootFromSkillPath,
  type LocalHarnessId,
  type LocalHarnessPreference,
} from '@/lib/local-harness'
import {
  listLocalHarnessModelOptions,
  localHarnessModelOption,
  localHarnessModelOptionKey,
  type LocalHarnessModelOption,
} from '@/features/local-harness/localHarnessModels'
import { useWorkbenchPaneSession } from './useWorkbenchPaneSession'
import { harnessModelCatalog } from '@/features/workbench/runtimeModelSelection'
import type { RuntimeTaskAddress } from '@/types/api'
import type { LocalHarnessWorkbenchSession } from './localHarnessWorkbench'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { TFunction } from 'i18next'
import type { DesktopPaneWorkspaceSession } from './desktopPaneWorkspaceSession'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import type { Dispatch, SetStateAction } from 'react'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'

const EMPTY_HARNESS_OPTIONS: LocalHarnessModelOption[] = []

interface Input {
  captureScope: DesktopPaneWorkspaceSession['captureScope']
  onLocalHarnessSessionStarted: NonNullable<
    DesktopWorkbenchMainProps['onLocalHarnessSessionStarted']
  >
  activeLocalHarnessSession: LocalHarnessWorkbenchSession | null
  projectChat: WorkbenchPaneContextValue['projectChat']
  services: WorkbenchServices
  t: TFunction<'common'>
  currentRuntimeTask: RuntimeTaskAddress | null
  paneModelChat: ProjectChatControls
  newChatLauncher: 'conversation' | RuntimeProviderId
  handoffModelKey?: string | null
  localHarnessModelKeys: Partial<Record<LocalHarnessId, string | null>>
  enabledLocalHarnesses: LocalHarnessPreference[]
  localHarnesses: LocalHarnessDescriptor[]
  setCentralHarnessStarting: Dispatch<SetStateAction<boolean>>
  centralHarnessError: string | null
  setCentralHarnessError: Dispatch<SetStateAction<string | null>>
  defaultEmbeddedBrowserLabel: string
  submitPaneInput: ReturnType<typeof useWorkbenchPaneSession>['send']
  centralHarnessRequestIdRef: DesktopPaneWorkspaceSession['resources']['centralHarnessRequestIdRef']
  ownershipKey: string
}
export function useDesktopPaneHarnessActions({
  captureScope,
  onLocalHarnessSessionStarted,
  activeLocalHarnessSession,
  projectChat,
  services,
  t,
  currentRuntimeTask,
  paneModelChat,
  newChatLauncher,
  handoffModelKey,
  localHarnessModelKeys,
  enabledLocalHarnesses,
  localHarnesses,
  setCentralHarnessStarting,
  centralHarnessError,
  setCentralHarnessError,
  defaultEmbeddedBrowserLabel,
  submitPaneInput,
  centralHarnessRequestIdRef,
  ownershipKey,
}: Input) {
  const selectedHarnessPreference =
    newChatLauncher === 'conversation'
      ? null
      : (enabledLocalHarnesses.find(preference => preference.id === newChatLauncher) ?? null)
  const getHarnessModelOptions = useCallback(
    (harnessId: LocalHarnessId) =>
      listLocalHarnessModelOptions(
        harnessId,
        paneModelChat.models,
        paneModelChat.selectedModel,
        paneModelChat.selectedModelOptions
      ),
    [paneModelChat.models, paneModelChat.selectedModel, paneModelChat.selectedModelOptions]
  )
  const configuredModelKey = useCallback(
    (preference: LocalHarnessPreference) =>
      Object.prototype.hasOwnProperty.call(localHarnessModelKeys, preference.id)
        ? localHarnessModelKeys[preference.id]
        : preference.modelKey,
    [localHarnessModelKeys]
  )
  const harnessId = selectedHarnessPreference?.id
  const catalog = harnessId
    ? harnessModelCatalog(currentRuntimeTask ? projectChat.models : paneModelChat.models)
    : null
  const harnessModelOptions = catalog?.options ?? EMPTY_HARNESS_OPTIONS
  const selectedHarnessModel = useMemo(() => {
    if (!selectedHarnessPreference) return null
    const key =
      handoffModelKey !== undefined
        ? handoffModelKey
        : configuredModelKey(selectedHarnessPreference)
    if (!key) return null
    const model = catalog?.byKey.get(key)
    if (!model || !catalog) return null
    if (
      !currentRuntimeTask &&
      paneModelChat.selectedModel &&
      localHarnessModelOptionKey(paneModelChat.selectedModel) === key
    )
      return localHarnessModelOption(model, { key, options: paneModelChat.selectedModelOptions })
    return catalog.byModel.get(model)!.item
  }, [
    catalog,
    configuredModelKey,
    handoffModelKey,
    selectedHarnessPreference,
    currentRuntimeTask,
    paneModelChat.selectedModel,
    paneModelChat.selectedModelOptions,
  ])
  const selectedHarnessInstalled = Boolean(
    selectedHarnessPreference &&
    localHarnesses.some(harness => harness.id === selectedHarnessPreference.id && harness.installed)
  )
  const selectedHarnessExecutablePath =
    selectedHarnessPreference?.executablePath ??
    localHarnesses.find(harness => harness.id === selectedHarnessPreference?.id)?.executable_path ??
    undefined
  const activeNewChatLauncher =
    newChatLauncher !== 'conversation' && selectedHarnessInstalled
      ? newChatLauncher
      : 'conversation'
  const localPluginApi = useMemo(
    () => resolveRuntimeProviderExtension('plugins').createLocalPluginApi(),
    []
  )
  const resolveHarnessPluginRoots = useCallback(async () => {
    const [skillsResult, installedResult] = await Promise.allSettled([
      projectChat.listLocalSkills(),
      localPluginApi.listInstalledPlugins(),
    ])
    if (skillsResult.status === 'rejected') {
      console.warn('Failed to resolve local skill roots for local Harness:', skillsResult.reason)
    }
    if (installedResult.status === 'rejected') {
      console.warn(
        'Failed to resolve installed plugin roots for local Harness:',
        installedResult.reason
      )
    }
    const skills = skillsResult.status === 'fulfilled' ? skillsResult.value : []
    const installed = installedResult.status === 'fulfilled' ? installedResult.value : { items: [] }
    const skillRoots = skills.flatMap(skill => {
      if (!skill.plugin_name) return []
      const root = localHarnessPluginRootFromSkillPath(skill.path)
      return root ? [root] : []
    })
    const pluginLocations = installed.items.flatMap<LocalHarnessPluginLocation>(plugin => {
      if (
        !plugin.spec.enabled ||
        (plugin.spec.installState !== 'installed' &&
          plugin.spec.installState !== 'update_available')
      ) {
        return []
      }
      const sourcePayload = plugin.spec.sourcePayload ?? {}
      const marketplacePath =
        typeof sourcePayload.marketplacePath === 'string'
          ? sourcePayload.marketplacePath.trim()
          : ''
      const pluginName =
        (typeof sourcePayload.pluginName === 'string' && sourcePayload.pluginName.trim()) ||
        plugin.spec.source.pluginKey?.trim() ||
        ''
      return marketplacePath && pluginName ? [{ marketplacePath, pluginName }] : []
    })
    let resolvedRoots: string[] = []
    try {
      resolvedRoots = await resolveLocalHarnessPluginRoots(pluginLocations)
    } catch (error) {
      console.warn('Failed to resolve installed Agent Plugin roots for local Harness:', error)
    }
    return Array.from(new Set([...skillRoots, ...resolvedRoots]))
  }, [localPluginApi, projectChat])
  const launchHarnessSession = useCallback(
    async ({
      preference,
      model,
      resumeSession,
    }: {
      preference: LocalHarnessPreference
      model: LocalHarnessModelOption | null
      resumeSession: LocalHarnessWorkbenchSession
    }): Promise<LocalHarnessWorkbenchSession | null> => {
      const scope = captureScope()
      setCentralHarnessStarting(true)
      setCentralHarnessError(null)
      const requestId = centralHarnessRequestIdRef.current + 1
      centralHarnessRequestIdRef.current = requestId
      let proxyToken: string | null = null
      try {
        const pluginRoots = resumeSession.pluginRoots ?? (await resolveHarnessPluginRoots())
        if (!scope.isCurrent() || centralHarnessRequestIdRef.current !== requestId) return null
        const modelLaunch = model
          ? await services?.localHarnessModelApi?.resolveLaunch(preference.id, model)
          : null
        if (model && !modelLaunch) {
          throw new Error(t('workbench.harness_model_required', '请选择可用的 Wework 模型'))
        }
        proxyToken = modelLaunch?.proxyToken ?? null
        if (!scope.isCurrent() || centralHarnessRequestIdRef.current !== requestId) {
          if (proxyToken) await services.localHarnessModelApi?.unregisterProxy(proxyToken)
          return null
        }
        const sessionId = await resumeLocalHarness({
          harnessId: preference.id,
          cwd: resumeSession.cwd,
          executablePath: preference.executablePath,
          args: buildLocalHarnessLaunchArgs(preference, modelLaunch?.modelId ?? null),
          pluginRoots,
          proxyToken: modelLaunch?.proxyToken,
          modelKey: model?.key ?? null,
          resumeSessionId: resumeSession.sessionId,
          env: {
            ...preference.env,
            ...(modelLaunch?.env ?? {}),
            WEWORK_EMBEDDED_BROWSER_LABEL: defaultEmbeddedBrowserLabel,
          },
        })
        if (!scope.isCurrent() || centralHarnessRequestIdRef.current !== requestId) {
          await closeLocalTerminal(sessionId)
          if (modelLaunch) {
            await services?.localHarnessModelApi?.unregisterProxy(modelLaunch.proxyToken)
          }
          return null
        }
        const session: LocalHarnessWorkbenchSession = {
          ...resumeSession,
          sessionId,
          active: true,
          modelKey: model?.key ?? null,
          pluginRoots,
          proxyToken: modelLaunch?.proxyToken,
        }
        onLocalHarnessSessionStarted(session)
        return session
      } catch (error) {
        console.error('Failed to launch local Harness session:', {
          harnessId: preference.id,
          resumeSessionId: resumeSession.sessionId,
          error,
        })
        if (proxyToken) {
          await services?.localHarnessModelApi?.unregisterProxy(proxyToken)
        }
        if (!scope.isCurrent() || centralHarnessRequestIdRef.current !== requestId) return null
        setCentralHarnessError(formatOperationError(error, t('workbench.harness_start_failed')))
        return null
      } finally {
        if (scope.isCurrent() && centralHarnessRequestIdRef.current === requestId)
          setCentralHarnessStarting(false)
      }
    },
    [
      setCentralHarnessError,
      captureScope,
      setCentralHarnessStarting,
      centralHarnessRequestIdRef,
      resolveHarnessPluginRoots,
      services,
      defaultEmbeddedBrowserLabel,
      onLocalHarnessSessionStarted,
      t,
    ]
  )
  const activeHarnessResumePreference =
    activeLocalHarnessSession && !activeLocalHarnessSession.active
      ? (enabledLocalHarnesses.find(
          candidate => candidate.id === activeLocalHarnessSession.harnessId
        ) ?? null)
      : null
  const activeHarnessResumeModelKey = activeLocalHarnessSession?.modelKey?.trim() || null
  const harnessModelsReady = paneModelChat.isModelSelectionReady ?? true
  const activeHarnessResumeModel =
    activeLocalHarnessSession && activeHarnessResumePreference
      ? (getHarnessModelOptions(activeHarnessResumePreference.id).find(
          option => option.key === activeHarnessResumeModelKey
        ) ?? null)
      : null
  const activeHarnessResumeError =
    activeLocalHarnessSession && !activeLocalHarnessSession.active
      ? !activeHarnessResumePreference
        ? t('workbench.harness_resume_disabled', {
            name: localHarnessLabel(activeLocalHarnessSession.harnessId),
            defaultValue: `${localHarnessLabel(activeLocalHarnessSession.harnessId)} 已禁用，无法恢复会话`,
          })
        : harnessModelsReady && activeHarnessResumeModelKey && !activeHarnessResumeModel
          ? t('workbench.harness_model_required', '请选择可用的 Wework 模型')
          : null
      : null
  const harnessResumeLaunchError = useLocalHarnessResume({
    get ownerKey() {
      return ownershipKey
    },
    session: activeLocalHarnessSession,
    preference: activeHarnessResumePreference,
    model: activeHarnessResumeModel,
    modelKey: activeHarnessResumeModelKey,
    modelsReady: harnessModelsReady,
    launch: launchHarnessSession,
    t,
  })
  const activeHarnessDisplayError =
    activeHarnessResumeError ??
    (harnessResumeLaunchError &&
    harnessResumeLaunchError.sessionId === activeLocalHarnessSession?.sessionId
      ? harnessResumeLaunchError.message
      : null) ??
    centralHarnessError
  const selectedHarnessPermissionMode = selectedHarnessPreference
    ? (findRuntimeProvider(selectedHarnessPreference.id)?.harnessLaunch?.mapRuntimePermissionMode(
        selectedHarnessPreference.permissionMode
      ) ?? 'default')
    : undefined
  const submitWorkbenchInput = async (value?: string, options?: RuntimePaneSendOptions) => {
    if (currentRuntimeTask || activeNewChatLauncher === 'conversation') {
      return submitPaneInput(value, options)
    }
    const provider = findRuntimeProvider(activeNewChatLauncher)
    return submitPaneInput(value, {
      ...options,
      runtime: provider?.id ?? activeNewChatLauncher,
      runtimeExecutablePath: selectedHarnessExecutablePath,
      runtimePermissionMode: selectedHarnessPermissionMode,
      modelSelection: selectedHarnessModel
        ? {
            modelName: selectedHarnessModel.model.name,
            modelType: selectedHarnessModel.model.type,
            options: selectedHarnessModel.options,
          }
        : null,
    })
  }
  return {
    selectedHarnessPreference,
    selectedHarnessExecutablePath,
    selectedHarnessPermissionMode,
    getHarnessModelOptions,
    harnessModelOptions,
    selectedHarnessModel,
    activeNewChatLauncher,
    activeHarnessDisplayError,
    submitWorkbenchInput,
  }
}
