import { requestRunnerSelection, type RunnerSelectionRequest } from '@/lib/runner-selection'
import {
  cloudRunnerModels,
  runnerModelKey,
  type RunnerEnvironment,
  type RunnerSelection,
} from '@wegent/collaboration'
import type { UnifiedModel } from '@/types/api'

export function assignmentCatalog(models: UnifiedModel[]) {
  const runners: ReturnType<typeof cloudRunnerModels> = []
  const byKey = new Map<string, UnifiedModel>()
  for (const model of models) {
    for (const runner of cloudRunnerModels([model])) {
      runners.push(runner)
      const key = runnerModelKey(runner)
      if (!byKey.has(key)) byKey.set(key, model)
    }
  }
  return { models, runners, byKey }
}

/** One assignment shares catalog reads and compatible choices, never another Issue's answers. */
export function createAssignmentRouting(
  readEnvironments: () => Promise<RunnerEnvironment[]>,
  readModels?: () => Promise<UnifiedModel[]>
) {
  let environments: Promise<RunnerEnvironment[]> | undefined
  let models: Promise<ReturnType<typeof assignmentCatalog>> | undefined
  const choices = new Map<string, Promise<RunnerSelection>>()
  let previous: Promise<RunnerSelection> | undefined
  return {
    environments: () => (environments ??= readEnvironments()),
    models: () => (models ??= (readModels?.() ?? Promise.resolve([])).then(assignmentCatalog)),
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
