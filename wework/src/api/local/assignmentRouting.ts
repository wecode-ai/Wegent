import {
  requestRunnerSelection,
  type RunnerSelectionRequest,
} from '@wegent/collaboration/runner-selection'
import {
  cloudRunnerModels,
  runnerModelKey,
  type RunnerEnvironment,
  type RunnerSelection,
} from '@wegent/collaboration'
import type { UnifiedModel } from '@/types/api'

function assignmentCatalog(models: UnifiedModel[]) {
  const byKey = new Map<string, UnifiedModel>()
  for (const model of models) {
    for (const runner of cloudRunnerModels([model])) {
      const key = runnerModelKey(runner)
      if (!byKey.has(key)) byKey.set(key, model)
    }
  }
  return { models, byKey }
}

/** Share in-flight and successful reads within one operation. A failed read can be retried. */
export function createAssignmentCatalogLoader(readModels?: () => Promise<UnifiedModel[]>) {
  let models: Promise<ReturnType<typeof assignmentCatalog>> | undefined
  return () =>
    (models ??= (readModels?.() ?? Promise.resolve([])).then(assignmentCatalog).catch(error => {
      models = undefined
      throw error
    }))
}

/** One assignment shares catalog reads and compatible choices, never another Issue's answers. */
export function createAssignmentRouting(
  readEnvironments: () => Promise<RunnerEnvironment[]>,
  readModels?: () => Promise<UnifiedModel[]>
) {
  let environments: Promise<RunnerEnvironment[]> | undefined
  const choices = new Map<string, Promise<RunnerSelection>>()
  let previous: Promise<RunnerSelection> | undefined
  return {
    environments: () => (environments ??= readEnvironments()),
    models: createAssignmentCatalogLoader(readModels),
    select(request: RunnerSelectionRequest) {
      const { execution_policy: execution, model_policy: model } = request
      const key = JSON.stringify([
        request.runtime,
        execution.mode,
        execution.environment_id,
        model.mode === 'fixed' ? runnerModelKey(model.model) : null,
        request.cloud_only,
        request.recovery_from_environment_id,
      ])
      const existing = choices.get(key)
      if (existing) return existing
      // Different policies require distinct answers. Cancellation rejects the whole chain
      // before any later dialog is added to the global selection queue.
      const ask = () => requestRunnerSelection(request)
      previous = previous ? previous.then(ask) : ask()
      choices.set(key, previous)
      return previous
    },
  }
}
