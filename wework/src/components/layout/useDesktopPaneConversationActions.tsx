import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useCloudDeviceUpgradeReminder } from '@/features/cloud-devices/useWorkbenchCloudDeviceRestarts'
import { useCallback } from 'react'
import { CloudConnectorAuthCard, ConnectorAuthCard } from '@/components/chat/ConnectorAuthCard'
import { useLocalConnectorAuthRecovery } from '@/features/plugins/useLocalConnectorAuthRecovery'
import { updateAppPreferences } from '@/desktop/appPreferences'
import { getRuntimeTaskChatScopeKey } from '@/features/workbench/workbenchProviderHelpers'
import { requestWorkbenchComposerFocus } from '@/lib/workbenchComposerFocus'
import { useWorkbenchPaneSession } from './useWorkbenchPaneSession'
import { type TaskSupervisorConfig } from './TaskSupervisorControl'
import type {
  ModelSelectionConfig,
  RuntimeSupervisorMode,
  RuntimeSupervisorSuggestion,
  RuntimeTaskAddress,
} from '@/types/api'
import { useWorkbenchCloudProjectContext } from './useWorkbenchCloudProjectContext'
import type { TFunction } from 'i18next'
import type { Dispatch, SetStateAction } from 'react'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'

interface Input {
  workbenchVisible: boolean
  onRuntimeTaskCreated: (paneKey: string, address: RuntimeTaskAddress) => void | (() => void)
  onParallelTasksReady?: (paneKey: string, addresses: readonly RuntimeTaskAddress[]) => void
  paneActive: boolean
  paneVisible: boolean
  t: TFunction<'common'>
  currentRuntimeTask: RuntimeTaskAddress | null
  paneKey: string
  paneSession: ReturnType<typeof useWorkbenchPaneSession>
  sendPaneInput: ReturnType<typeof useWorkbenchPaneSession>['send']
  getDraftEditVersion: ReturnType<typeof useWorkbenchPaneSession>['getDraftEditVersion']
  pendingSupervisorConfig: TaskSupervisorConfig | null
  setPendingSupervisorConfig: Dispatch<SetStateAction<TaskSupervisorConfig | null>>
  prepareSubmission: ReturnType<typeof useWorkbenchCloudProjectContext>['prepareSubmission']
  runtimeWorkApi: WorkbenchServices['runtimeWorkApi']
}
export function useDesktopPaneConversationActions({
  workbenchVisible,
  onRuntimeTaskCreated,
  onParallelTasksReady,
  paneActive,
  paneVisible,
  t,
  currentRuntimeTask,
  paneKey,
  paneSession,
  sendPaneInput,
  getDraftEditVersion,
  pendingSupervisorConfig,
  setPendingSupervisorConfig,
  prepareSubmission,
  runtimeWorkApi,
}: Input) {
  const setSupervisorForAddress = useCallback(
    async (address: RuntimeTaskAddress, config: TaskSupervisorConfig) => {
      if (!runtimeWorkApi) return null
      const response = await runtimeWorkApi.setRuntimeSupervisor({
        address,
        mode: config.mode,
        instructions: config.instructions,
        modelSelection: config.modelSelection,
        intervalSeconds: config.intervalSeconds,
        ...(config.reviewMode ? { reviewMode: config.reviewMode } : {}),
        ...(config.triggerMode ? { triggerMode: config.triggerMode } : {}),
        ...(config.reviewTargets !== undefined ? { reviewTargets: config.reviewTargets } : {}),
        ...(config.maxAutoCorrectionsPerUserTurn !== undefined
          ? { maxAutoCorrectionsPerUserTurn: config.maxAutoCorrectionsPerUserTurn }
          : {}),
        ...(config.dataEgressAcknowledged !== undefined
          ? { dataEgressAcknowledged: config.dataEgressAcknowledged }
          : {}),
      })
      if (!response.accepted) {
        throw new Error(response.error || t('workbench.supervisor_set_failed'))
      }
      return response.supervisor
    },
    [runtimeWorkApi, t]
  )
  const { getInput } = paneSession
  const remindOnUse = useCloudDeviceUpgradeReminder()
  const sendPaneInputWithContext = useCallback(
    async (value?: string, options?: RuntimePaneSendOptions) => {
      const sourcePaneKey = paneKey
      const supervisorConfig = currentRuntimeTask ? null : pendingSupervisorConfig
      const description = value ?? getInput()
      const draftEditVersion = getDraftEditVersion()
      const cloudSubmission = prepareSubmission(description)
      const discardTransfers: Array<() => void> = []
      try {
        const accepted = await sendPaneInput(value, {
          ...options,
          onParallelTaskReady: cloudSubmission.onParallelTaskReady,
          onRuntimeTaskCreationAbandoned: cloudSubmission.onRuntimeTaskCreationAbandoned,
          onParallelTasksReady: onParallelTasksReady
            ? addresses => onParallelTasksReady(sourcePaneKey, addresses)
            : undefined,
          draftEditVersion,
          additionalContext: cloudSubmission.additionalContext,
          cloudProjectId: cloudSubmission.cloudProjectId,
          origin: cloudSubmission.origin,
          initialSupervisor: supervisorConfig,
          onRuntimeTaskCreated: address => {
            const discard = onRuntimeTaskCreated(sourcePaneKey, address)
            if (discard) discardTransfers.push(discard)
            cloudSubmission.onRuntimeTaskCreated(address)
            options?.onRuntimeTaskCreated?.(address)
            requestWorkbenchComposerFocus(getRuntimeTaskChatScopeKey(address))
          },
          onRuntimeTaskReady: address => {
            options?.onRuntimeTaskReady?.(address)
            remindOnUse?.(address.deviceId)
            if (supervisorConfig) {
              setPendingSupervisorConfig(null)
            }
          },
        })
        if (accepted && currentRuntimeTask) remindOnUse?.(currentRuntimeTask.deviceId)
        if (accepted === false) for (const discard of discardTransfers) discard()
        return accepted
      } catch (error) {
        for (const discard of discardTransfers) discard()
        throw error
      }
    },
    [
      paneKey,
      currentRuntimeTask,
      pendingSupervisorConfig,
      getInput,
      getDraftEditVersion,
      prepareSubmission,
      sendPaneInput,
      onRuntimeTaskCreated,
      onParallelTasksReady,
      setPendingSupervisorConfig,
      remindOnUse,
    ]
  )
  const cloudConnection = useOptionalCloudConnection()
  const connectorAuthRecovery = useLocalConnectorAuthRecovery({
    active: paneActive && paneVisible && workbenchVisible,
    onError: message => paneSession.setError(message),
    messages: paneSession.messages,
    cloudConnection: {
      apiBaseUrl: cloudConnection.apiBaseUrl,
      token: cloudConnection.token,
    },
    onResumeSend: async input => {
      await paneSession.sendContinuation(input)
    },
  })

  const connectorAuthCard = connectorAuthRecovery.pending ? (
    connectorAuthRecovery.pending.cloud ? (
      <CloudConnectorAuthCard
        slug={connectorAuthRecovery.pending.cloud.slug}
        apiBaseUrl={cloudConnection.apiBaseUrl}
        token={cloudConnection.token}
        onSuccess={() => {
          void connectorAuthRecovery.completePending()
        }}
        onCancel={connectorAuthRecovery.clearPending}
      />
    ) : (
      <ConnectorAuthCard
        target={connectorAuthRecovery.pending.target}
        title={connectorAuthRecovery.pending.title}
        onSuccess={() => {
          void connectorAuthRecovery.completePending()
        }}
        onCancel={connectorAuthRecovery.clearPending}
      />
    )
  ) : null

  const submitPaneInput = useCallback(
    async (value?: string, options?: RuntimePaneSendOptions) => {
      connectorAuthRecovery.clearPending()
      return sendPaneInputWithContext(value, options)
    },
    [connectorAuthRecovery, sendPaneInputWithContext]
  )
  const setTaskSupervisor = useCallback(
    async (
      mode: RuntimeSupervisorMode,
      instructions: string,
      modelSelection: ModelSelectionConfig | null,
      intervalSeconds: number,
      extra?: Pick<
        TaskSupervisorConfig,
        | 'reviewMode'
        | 'triggerMode'
        | 'reviewTargets'
        | 'maxAutoCorrectionsPerUserTurn'
        | 'dataEgressAcknowledged'
      >
    ) => {
      const config: TaskSupervisorConfig = {
        mode,
        instructions,
        modelSelection,
        intervalSeconds,
        ...(extra ?? {}),
      }
      if (!currentRuntimeTask) {
        setPendingSupervisorConfig(config)
        await updateAppPreferences({
          ...(modelSelection ? { supervisorModelSelection: modelSelection } : {}),
          supervisorIntervalSeconds: intervalSeconds,
        })
        return null
      }
      const nextSupervisor = await setSupervisorForAddress(currentRuntimeTask, config)
      await updateAppPreferences({
        ...(modelSelection ? { supervisorModelSelection: modelSelection } : {}),
        supervisorIntervalSeconds: intervalSeconds,
      })
      return nextSupervisor
    },
    [currentRuntimeTask, setPendingSupervisorConfig, setSupervisorForAddress]
  )
  const clearTaskSupervisor = useCallback(async () => {
    if (!currentRuntimeTask) {
      setPendingSupervisorConfig(null)
      return
    }
    if (!runtimeWorkApi) return
    const response = await runtimeWorkApi.clearRuntimeSupervisor({
      address: currentRuntimeTask,
    })
    if (!response.accepted) {
      throw new Error(response.error || t('workbench.supervisor_clear_failed'))
    }
  }, [currentRuntimeTask, runtimeWorkApi, setPendingSupervisorConfig, t])
  const runTaskSupervisorNow = useCallback(async () => {
    if (!currentRuntimeTask || !runtimeWorkApi) return null
    const response = await runtimeWorkApi.runRuntimeSupervisorNow({
      address: currentRuntimeTask,
    })
    if (!response.accepted) {
      throw new Error(response.error || t('workbench.supervisor_run_now_failed'))
    }
    return response.supervisor
  }, [currentRuntimeTask, runtimeWorkApi, t])
  const resolveTaskSupervisorSuggestion = useCallback(
    async (suggestion: RuntimeSupervisorSuggestion, status: 'accepted' | 'dismissed') => {
      if (!currentRuntimeTask || !runtimeWorkApi) return
      const response = await runtimeWorkApi.resolveRuntimeSupervisor({
        address: currentRuntimeTask,
        suggestionId: suggestion.id,
        status,
        ...(status === 'accepted'
          ? { send: true, clientUserMessageId: `supervisor-accept-${suggestion.id}` }
          : {}),
      })
      if (!response.accepted) {
        throw Object.assign(new Error(response.error || t('workbench.supervisor_resolve_failed')), {
          code: response.code,
        })
      }
    },
    [currentRuntimeTask, runtimeWorkApi, t]
  )
  return {
    connectorAuthCard,
    submitPaneInput,
    setTaskSupervisor,
    clearTaskSupervisor,
    runTaskSupervisorNow,
    resolveTaskSupervisorSuggestion,
  }
}
