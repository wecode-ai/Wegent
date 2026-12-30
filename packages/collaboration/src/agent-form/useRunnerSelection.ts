import { useCallback, useMemo, useState } from 'react'
import { useAgentRouting } from './useAgentRouting'
import { runnerSupportsModel, type RunnerEnvironment } from './runnerRouting'
import type { PendingRunnerSelection as Pending } from './runnerSelectionSource'

export function useRunnerSelection(pending: Pending, close: () => void, cancelMessage: string) {
  const api = useMemo(
    () => ({
      listEnvironments: async () => pending.request.environments,
      listNativeModels: async (environment: RunnerEnvironment) => environment,
      listModels: async () => {
        const models = pending.request.cloud_models
        return typeof models === 'function' ? models() : models
      },
    }),
    [pending]
  )
  const routing = useAgentRouting(api, pending.request.runtime, 'execution', {
    cloudOnly: pending.request.cloud_only,
  })
  const legacyFixedModel =
    pending.request.model_policy.mode === 'fixed' && !pending.request.model_policy.model.source
  const modelAvailable = legacyFixedModel
    ? routing.candidates.some(environment =>
        runnerSupportsModel(environment, pending.request.model_policy.model!)
      )
    : routing.modelAvailable
  const loadRouting = routing.load
  const changePolicy = routing.setExecutionPolicy
  const modelPolicy = pending.request.model_policy
  const setExecutionPolicy = useCallback<typeof changePolicy>(
    policy => {
      // A fixed model belongs to the agent. Only a user-picked native model is device-specific.
      if (modelPolicy.mode === 'fixed') loadRouting(policy ?? undefined, modelPolicy)
      else changePolicy(policy)
    },
    [changePolicy, loadRouting, modelPolicy]
  )
  const [initialized, setInitialized] = useState<Pending | null>(null)
  // Routing load only initializes React state owned by this dialog.
  if (initialized !== pending) {
    setInitialized(pending)
    loadRouting(
      pending.request.execution_policy.mode === 'user_select'
        ? pending.request.runtime !== 'acp' &&
          !pending.request.automatic &&
          pending.request.environments.some(environment => environment.project_authorized)
          ? { mode: 'project_pool' }
          : undefined
        : pending.request.execution_policy,
      pending.request.model_policy.mode === 'fixed' ? pending.request.model_policy : undefined
    )
  }
  const cancel = () => {
    const error = new Error(cancelMessage)
    error.name = 'RunnerSelectionCancelled'
    pending.reject(error)
    close()
  }
  const valid =
    routing.executionPolicy !== null &&
    modelAvailable &&
    routing.candidates.some(
      environment => routing.model && runnerSupportsModel(environment, routing.model)
    ) &&
    routing.executionPolicy?.mode !== 'user_select' &&
    (pending.request.model_policy.mode === 'fixed' || routing.model !== null)
  const confirm = () => {
    if (!valid) return
    pending.resolve({
      ...(pending.request.execution_policy.mode === 'user_select'
        ? { execution_policy: routing.executionPolicy! }
        : {}),
      ...(pending.request.model_policy.mode === 'user_select' ? { model: routing.model! } : {}),
    })
    close()
  }
  return { routing: { ...routing, setExecutionPolicy }, modelAvailable, valid, cancel, confirm }
}
