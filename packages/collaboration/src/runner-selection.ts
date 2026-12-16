import type {
  AgentExecutionPolicy,
  AgentModelPolicy,
  RunnerEnvironment,
  RunnerModelIdentity,
  RunnerSelection,
} from './agent-form/runnerRouting'
import type { UnifiedModel } from '@wegent/chat-core/models'

export interface RunnerSelectionRequest {
  runtime: RunnerModelIdentity['runtime']
  execution_policy: AgentExecutionPolicy
  model_policy: AgentModelPolicy
  environments: RunnerEnvironment[]
  cloud_models: UnifiedModel[] | (() => Promise<UnifiedModel[]>)
  cloud_only: boolean
  automatic?: boolean
  recovery_from_environment_id?: string
}

type SelectionHandler = (request: RunnerSelectionRequest) => Promise<RunnerSelection>
let handler: SelectionHandler | undefined
export function registerRunnerSelectionHandler(value: SelectionHandler) {
  handler = value
  return () => {
    if (handler === value) handler = undefined
  }
}
export function requestRunnerSelection(request: RunnerSelectionRequest): Promise<RunnerSelection> {
  if (!handler)
    return Promise.reject(
      new Error('RUNNER_SELECTION_REQUIRED: choose an execution environment and model')
    )
  return handler(request).then(selection => ({
    ...selection,
    ...(request.recovery_from_environment_id
      ? { recovery_from_environment_id: request.recovery_from_environment_id }
      : {}),
  }))
}

export function runnerSelectionRequest(error: unknown): RunnerSelectionRequest | undefined {
  const detail = (error as { detail?: { runner_selection_request?: RunnerSelectionRequest } })
    ?.detail
  return detail?.runner_selection_request
}

// A server challenge authorizes a single resubmission after explicit selection.
export async function resolveRunnerSelectionBody(error: unknown, body: Record<string, unknown>) {
  const request = runnerSelectionRequest(error)
  if (!request) throw error
  const selection = await requestRunnerSelection(request).catch(cause => {
    throw request.recovery_from_environment_id ? error : cause
  })
  const next = { ...body }
  delete next.runnerSelection
  next.runner_selection = selection
  return next
}
