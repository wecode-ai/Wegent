import {
  resolveRunnerSelection,
  runnerModelKey,
  type AgentExecutionPolicy,
  type AgentModelPolicy,
  type RunnerEnvironment,
  type RunnerModelIdentity,
  type RunnerSelection,
} from './agent-form/runnerRouting'
import { isRunnerSelectionCancelled } from './execution-environment/runnerEnvironmentError'
import type { WorkspaceAutomationRule } from './ports/SharedWorkspaceApi'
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
export function requestRunnerSelection(
  request: RunnerSelectionRequest,
  select = handler
): Promise<RunnerSelection> {
  if (!select)
    return Promise.reject(
      new Error('RUNNER_SELECTION_REQUIRED: choose an execution environment and model')
    )
  return select(request).then(selection => ({
    ...selection,
    ...(request.recovery_from_environment_id
      ? { recovery_from_environment_id: request.recovery_from_environment_id }
      : {}),
  }))
}

function sameRunnerSelection(a?: RunnerSelection, b?: RunnerSelection) {
  if (a === b) return true
  return (
    a?.execution_policy?.mode === b?.execution_policy?.mode &&
    a?.execution_policy?.environment_id === b?.execution_policy?.environment_id &&
    a?.recovery_from_environment_id === b?.recovery_from_environment_id &&
    (a?.model === b?.model ||
      (a?.model &&
        b?.model &&
        a.model.source === b.model.source &&
        runnerModelKey(a.model) === runnerModelKey(b.model)))
  )
}

/** Only the operation changing a live assignment needs to read execution catalogs. */
export function needsAutomationRunnerValidation(
  rule: WorkspaceAutomationRule,
  previous?: WorkspaceAutomationRule
) {
  if (!rule.enabled || rule.targetKind === 'human') return false
  return (
    !previous?.enabled ||
    previous.targetKind !== rule.targetKind ||
    previous.targetId !== rule.targetId ||
    previous.executionDeviceId !== rule.executionDeviceId ||
    (previous.eventConfig?.execution_target ?? previous.eventConfig?.executionTarget) !==
      (rule.eventConfig?.execution_target ?? rule.eventConfig?.executionTarget) ||
    !sameRunnerSelection(previous.runnerSelection, rule.runnerSelection)
  )
}

type AutomationMember = {
  runtime: RunnerModelIdentity['runtime']
  executionPolicy?: AgentExecutionPolicy
  modelPolicy?: AgentModelPolicy
}

type AutomationCatalog = {
  byKey: ReadonlyMap<string, unknown>
  models: UnifiedModel[]
}

/** Resolve one rule against one catalog, keeping all fixed group policies intact. */
export async function validateAutomationRunnerSelection({
  rule,
  previous,
  members,
  environments,
  loadCatalog,
  onUnavailableModel,
}: {
  rule: WorkspaceAutomationRule
  previous?: WorkspaceAutomationRule
  members: AutomationMember[]
  environments: RunnerEnvironment[]
  loadCatalog(): Promise<AutomationCatalog>
  onUnavailableModel?: 'save_disabled'
}) {
  let catalog: AutomationCatalog | undefined
  const validate = ({ executionPolicy, modelPolicy, runtime }: AutomationMember) => {
    if (!executionPolicy || !modelPolicy) return
    resolveRunnerSelection({
      environments,
      cloudModels: catalog?.byKey,
      executionPolicy,
      modelPolicy,
      runtime,
      automatic: true,
      selection: {
        ...(executionPolicy.mode === 'user_select'
          ? { execution_policy: rule.runnerSelection?.execution_policy }
          : {}),
        ...(modelPolicy.mode === 'user_select' ? { model: rule.runnerSelection?.model } : {}),
      },
    })
  }
  const original = rule.runnerSelection
  for (const agent of members) {
    const { executionPolicy, modelPolicy, runtime } = agent
    if (!executionPolicy || !modelPolicy) continue
    const model = modelPolicy.model ?? rule.runnerSelection?.model
    if (model?.source === 'cloud') catalog ??= await loadCatalog()
    try {
      validate(agent)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      const unavailable = error.message.startsWith('RUNNER_MODEL_UNAVAILABLE:')
      if (unavailable && modelPolicy.mode === 'fixed' && onUnavailableModel === 'save_disabled') {
        rule.enabled = false
        return
      }
      const staleModel =
        unavailable &&
        modelPolicy.mode === 'user_select' &&
        previous?.id === rule.id &&
        previous.runnerSelection?.model &&
        rule.runnerSelection?.model &&
        runnerModelKey(previous.runnerSelection.model) ===
          runnerModelKey(rule.runnerSelection.model)
      if (
        !staleModel &&
        !/^(AUTOMATION_RUNNER_REQUIRED|RUNNER_MODEL_REQUIRED):/.test(error.message)
      )
        throw error
      const cloudModels =
        modelPolicy.mode === 'user_select' && !catalog
          ? async () => {
              catalog ??= await loadCatalog()
              return catalog.models
            }
          : (catalog?.models ?? [])
      rule.runnerSelection = {
        ...rule.runnerSelection,
        ...(await requestRunnerSelection({
          environments,
          cloud_models: cloudModels,
          cloud_only: executionPolicy.mode === 'project_pool',
          runtime,
          execution_policy: executionPolicy,
          model_policy: modelPolicy,
          automatic: true,
        })),
      }
      validate(agent)
    }
  }
  // A deferred choice must satisfy every member after the final selection.
  if (original !== rule.runnerSelection) members.forEach(validate)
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
    if (isRunnerSelectionCancelled(cause)) throw cause
    throw request.recovery_from_environment_id ? error : cause
  })
  const next = { ...body }
  delete next.runnerSelection
  next.runner_selection = selection
  return next
}
