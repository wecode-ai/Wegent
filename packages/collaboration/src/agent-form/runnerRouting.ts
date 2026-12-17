import { getCloudModelUpstreamApiFormat } from '@wegent/chat-core/model-execution'
import type { UnifiedModel } from '@wegent/chat-core/models'

export type AgentExecutionPolicy =
  | { mode: 'project_pool' | 'user_select'; environment_id?: never }
  | { mode: 'fixed'; environment_id: string }

export interface RunnerModelIdentity {
  runtime: 'codex' | 'claude_code' | 'acp'
  provider: string
  model_id: string
  source?: 'native' | 'cloud' | null
  cloud_model?: {
    name: string
    type: 'public' | 'user' | 'group'
    namespace: string
    resource_user_id: number
  } | null
}

export type AgentModelPolicy =
  | { mode: 'user_select'; model?: never }
  | { mode: 'fixed'; model: RunnerModelIdentity }

/** Persist configuration choices; live runner and model admission belongs to execution. */
export function agentDefinitionRouting(
  environmentId?: string,
  model?: RunnerModelIdentity
): {
  executionPolicy: AgentExecutionPolicy
  modelPolicy: AgentModelPolicy
} {
  return {
    executionPolicy: environmentId
      ? { mode: 'fixed', environment_id: environmentId }
      : { mode: 'user_select' },
    modelPolicy: model
      ? { mode: 'fixed', model: runnerModelIdentity(model) }
      : { mode: 'user_select' },
  }
}

export interface RunnerModel extends RunnerModelIdentity {
  provider_instance_id?: string
  provider_model_aliases?: string[]
  model_family?: {
    id: string
    label: string
    effort: { id: string; label: string; order: number }
  }
  label: string
  local_model_id: string
  account_label: string
  is_default: boolean
  default_reasoning_effort?: string | null
  supported_reasoning_efforts?: string[] | null
  supported_permission_modes?: string[]
  supported_command_approvals?: string[]
}

export interface RunnerEnvironment {
  id: string
  device_key: string
  app_device_id?: string
  name: string
  owner_type: 'user' | 'workspace'
  owner_id: string
  status: 'online' | 'offline' | 'unknown'
  project_authorized: boolean
  catalog_error?: string | null
  models: RunnerModel[]
  runtimes?: RunnerModelIdentity['runtime'][]
}

/** Native model references can be validated without connecting to a cloud catalog. */
export function requiresCloudModelCatalog(
  policy?: AgentModelPolicy,
  selection?: RunnerSelection
): boolean {
  const model = policy?.mode === 'fixed' ? policy.model : selection?.model
  return !model || model.source === 'cloud'
}

export function runnerModelKey(model: RunnerModelIdentity): string {
  if (model.source === 'cloud') {
    const ref = model.cloud_model
    return JSON.stringify([
      model.runtime,
      'cloud',
      ref?.type,
      ref?.namespace,
      ref?.resource_user_id,
      ref?.name,
    ])
  }
  return JSON.stringify([model.runtime, model.provider, model.model_id])
}

/** Execution references never include display metadata or provider credentials. */
export function runnerModelIdentity(model: RunnerModelIdentity): RunnerModelIdentity {
  return {
    runtime: model.runtime,
    provider: model.provider,
    model_id: model.model_id,
    ...(model.source ? { source: model.source } : {}),
    ...(model.cloud_model ? { cloud_model: model.cloud_model } : {}),
  }
}

export function cloudRunnerModelIdentity(
  model: UnifiedModel,
  runtime: RunnerModelIdentity['runtime']
): RunnerModelIdentity | null {
  const protocol = getCloudModelUpstreamApiFormat(model)
  if (
    runtime === 'acp' ||
    model.type === 'runtime' ||
    model.isActive === false ||
    model.compatibilityDisabled ||
    !protocol ||
    !model.namespace ||
    model.resourceUserId == null
  )
    return null
  return {
    runtime,
    source: 'cloud',
    provider: model.provider || protocol,
    model_id: model.modelId || model.name,
    cloud_model: {
      name: model.name,
      type: model.type,
      namespace: model.namespace,
      resource_user_id: model.resourceUserId,
    },
  }
}

/** Resource references and account labels only; never persist a model config. */
export function cloudRunnerModels(models: UnifiedModel[]): RunnerModel[] {
  const runtimes: RunnerModelIdentity['runtime'][] = ['codex', 'claude_code']
  return models.flatMap(model =>
    runtimes.flatMap(runtime => {
      const identity = cloudRunnerModelIdentity(model, runtime)
      return identity
        ? [
            {
              ...identity,
              label: model.displayName || model.name,
              local_model_id: '',
              account_label: 'cloud_gateway',
              is_default: false,
            },
          ]
        : []
    })
  )
}

export function runnerSupportsModel(
  environment: RunnerEnvironment,
  model: RunnerModelIdentity
): boolean {
  if (model.source === 'cloud')
    return Boolean(
      environment.runtimes?.includes(model.runtime) ||
      environment.models.some(candidate => candidate.runtime === model.runtime)
    )
  return environment.models.some(candidate => runnerModelKey(candidate) === runnerModelKey(model))
}

export function policyEnvironments(
  environments: RunnerEnvironment[],
  policy: AgentExecutionPolicy | null,
  hasProject: boolean
): RunnerEnvironment[] {
  if (!policy) return []
  if (policy.mode === 'fixed') return environments.filter(item => item.id === policy.environment_id)
  if (policy.mode === 'project_pool' && hasProject)
    return environments.filter(item => item.project_authorized)
  return environments
}

export function policyModels(
  environments: RunnerEnvironment[],
  runtime: RunnerModelIdentity['runtime'],
  policy: AgentExecutionPolicy | null,
  cloudModels: RunnerModel[] = [],
  cloudOnly = false
) {
  const models = new Map<string, RunnerModel & { environments: string[] }>()
  if (!policy) return []
  if (policy.mode === 'fixed')
    environments = environments.filter(item => item.id === policy.environment_id)
  const cloudRuntimeAvailable =
    policy.mode !== 'fixed' ||
    environments.some(
      environment =>
        environment.runtimes?.includes(runtime) ||
        environment.models.some(model => model.runtime === runtime)
    )
  for (const model of cloudModels) {
    if (model.runtime !== runtime || !cloudRuntimeAvailable) continue
    models.set(runnerModelKey(model), { ...model, environments: [] })
  }
  if (policy.mode !== 'fixed' || cloudOnly) return [...models.values()]
  for (const environment of environments) {
    for (const model of environment.models) {
      if (model.runtime !== runtime) continue
      const key = runnerModelKey(model)
      const previous = models.get(key)
      const source = `${environment.name}${model.account_label ? ` · ${model.account_label}` : ''}`
      models.set(key, {
        ...model,
        environments: [...(previous?.environments ?? []), source],
      })
    }
  }
  return [...models.values()]
}

export interface RunnerSelection {
  execution_policy?: AgentExecutionPolicy
  model?: RunnerModelIdentity
  recovery_from_environment_id?: string
}

/**
 * A saved fixed cloud reference carries the full execution identity even when
 * the admin has since hidden the model from the discovery catalog. The server
 * still resolves and authorizes that persisted reference when the task runs,
 * so discovery membership is not the authorization source for it.
 */
function isPersistedCloudReference(
  modelPolicy: AgentModelPolicy,
  model: RunnerModelIdentity
): boolean {
  const reference = model.cloud_model
  return (
    modelPolicy.mode === 'fixed' &&
    model.source === 'cloud' &&
    Boolean(reference?.name && reference.type && reference.namespace) &&
    typeof reference?.resource_user_id === 'number'
  )
}

/** Resolve a local execution using the same rules as the server queue. */
export function resolveRunnerSelection(input: {
  environments: RunnerEnvironment[]
  cloudModels?: RunnerModel[] | ReadonlyMap<string, unknown>
  executionPolicy: AgentExecutionPolicy
  modelPolicy: AgentModelPolicy
  runtime: RunnerModelIdentity['runtime']
  selection?: RunnerSelection
  boundEnvironmentId?: string
  defaultEnvironmentId?: string | null
  automatic?: boolean
}) {
  let policy = input.executionPolicy
  let source: string = policy.mode
  const selection = input.selection ?? {}
  if (policy.mode === 'user_select') {
    if (selection.execution_policy && selection.execution_policy.mode !== 'user_select') {
      policy = selection.execution_policy
      source = 'execution_selection'
    } else if (input.automatic) {
      throw new Error('AUTOMATION_RUNNER_REQUIRED: configure the automation environment')
    } else if (input.boundEnvironmentId) {
      policy = { mode: 'fixed', environment_id: input.boundEnvironmentId }
      source = 'issue_binding'
    } else {
      policy = { mode: 'project_pool' }
      source = 'project_pool'
    }
  } else if (
    selection.execution_policy &&
    (selection.execution_policy.mode !== policy.mode ||
      selection.execution_policy.environment_id !== policy.environment_id)
  ) {
    throw new Error('RUNNER_POLICY_FIXED: this agent has a fixed environment rule')
  }
  let candidates = policyEnvironments(input.environments, policy, true)
  const recovery =
    !!input.boundEnvironmentId &&
    !input.automatic &&
    selection.recovery_from_environment_id === input.boundEnvironmentId &&
    !candidates.some(item => item.id === input.boundEnvironmentId)
  if (input.boundEnvironmentId && !recovery)
    candidates = candidates.filter(item => item.id === input.boundEnvironmentId)
  if (!candidates.length)
    throw new Error(
      input.boundEnvironmentId
        ? 'ISSUE_RUNNER_CONFLICT: the bound runner is not authorized for this policy'
        : 'RUNNER_ENVIRONMENT_UNAVAILABLE: no environment is authorized'
    )
  let model = input.modelPolicy.mode === 'fixed' ? input.modelPolicy.model : selection.model
  if (
    input.modelPolicy.mode === 'fixed' &&
    selection.model &&
    runnerModelKey(selection.model) !== runnerModelKey(model!)
  ) {
    throw new Error('RUNNER_MODEL_FIXED: this agent has a fixed model')
  }
  if (
    !model &&
    !input.automatic &&
    (policy.mode === 'fixed' ||
      (input.runtime !== 'acp' &&
        input.executionPolicy.mode === 'user_select' &&
        source === 'project_pool'))
  ) {
    const defaults = candidates.map(environment =>
      environment.models.find(item => item.runtime === input.runtime && item.is_default)
    )
    if (
      defaults.every(item => item && (policy.mode === 'fixed' || item.source !== 'native')) &&
      new Set(defaults.map(item => runnerModelKey(item!))).size === 1
    )
      model = defaults[0]
  }
  if (!model) throw new Error('RUNNER_MODEL_REQUIRED: select a model before execution')
  if (model.runtime !== input.runtime)
    throw new Error('RUNNER_RUNTIME_MISMATCH: the model does not support this runtime')
  const selectedModel = runnerModelIdentity(model)
  if ((model.source === 'native' || model.runtime === 'acp') && policy.mode !== 'fixed')
    throw new Error('RUNNER_MODEL_UNAVAILABLE: local models require a fixed environment')
  if (model.source === 'cloud' && !isPersistedCloudReference(input.modelPolicy, model)) {
    const key = runnerModelKey(model)
    const available = Array.isArray(input.cloudModels)
      ? input.cloudModels.some(item => runnerModelKey(item) === key)
      : input.cloudModels?.has(key)
    if (!available)
      throw new Error(
        'RUNNER_MODEL_UNAVAILABLE: the cloud model is unavailable or no longer authorized'
      )
  }
  candidates = candidates.filter(item => runnerSupportsModel(item, selectedModel))
  if (!candidates.length)
    throw new Error('RUNNER_MODEL_UNAVAILABLE: no authorized environment supports this model')
  if (policy.mode === 'project_pool' && !input.automatic && input.defaultEnvironmentId) {
    const preferred = candidates.findIndex(
      item => item.id === input.defaultEnvironmentId && item.status === 'online'
    )
    if (preferred > 0) candidates.unshift(...candidates.splice(preferred, 1))
  }
  return {
    candidates,
    model: selectedModel,
    source,
    execution_policy: policy,
    model_source:
      input.modelPolicy.mode === 'fixed'
        ? 'agent_fixed'
        : selection.model
          ? 'execution_selection'
          : 'environment_default',
    ...(recovery ? { recovery_from_environment_id: input.boundEnvironmentId } : {}),
  }
}

// A group override only changes the member's execution copy, never its source.
export function groupAgentModels(group: import('../types').CollaborationGroup) {
  const members = new Map<string, RunnerModelIdentity | undefined>()
  if (group.leader.kind === 'agent') members.set(group.leader.id, undefined)
  for (const member of group.members) {
    if (member.kind === 'agent' && !members.has(member.id))
      members.set(member.id, member.model_override)
  }
  return members
}
