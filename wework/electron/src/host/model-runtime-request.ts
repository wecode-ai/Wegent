import {
  modelInterfaceProviderId,
  modelInterfaceRunnerConfig,
  resolveModelInterface,
  hasNativeModelReference,
  isNativeModelRuntimeMethod,
  modelHarnessUpstream,
} from './model-interface-runtime.js'
import type { ModelConfigurationStore } from './model-configuration-store.js'
import type { ModelApiFormat } from './model-configuration-contract.js'
import { HostCapabilityError } from './capability-router.js'
import {
  ModelRuntimeTrace,
  type RecordModelRuntimeDiagnostic,
} from './model-runtime-diagnostics.js'

export interface ModelRuntimeTransport {
  request(method: string, params: Record<string, unknown>, deviceId?: string): Promise<unknown>
  dispose(): void
}

interface LocalModelRuntimeTransport extends ModelRuntimeTransport {
  createPersonalTask?(params: Record<string, unknown>): Promise<unknown>
  sendPersonalMessage?(params: Record<string, unknown>): Promise<unknown>
}

type NativeModelRequests = Map<string, ReturnType<ModelConfigurationStore['runtimeModel']>>

function modelProtocol(value: Record<string, unknown>, inherited: ModelApiFormat): ModelApiFormat {
  const runtime =
    value.runtime ??
    value.runnerModelRuntime ??
    (value.address as { runtime?: string } | undefined)?.runtime
  if (runtime === 'claude_code') return 'anthropic-messages'
  if (runtime === 'codex') return 'openai-responses'
  return inherited
}

/** Materialize secrets only inside the host, immediately before an existing runtime RPC. */
export class ModelRuntimeRequest {
  constructor(
    private readonly store: ModelConfigurationStore,
    private readonly local: LocalModelRuntimeTransport,
    private readonly remote: (input: Record<string, unknown>) => Promise<ModelRuntimeTransport>,
    private readonly resolveProxy: (
      url: string,
      trace: ModelRuntimeTrace
    ) => Promise<string | null>,
    private readonly recordDiagnostic?: RecordModelRuntimeDiagnostic
  ) {}

  async request(input: Record<string, unknown>): Promise<unknown> {
    const { method, params, deviceId } = input
    if (typeof method !== 'string' || !isNativeModelRuntimeMethod(method))
      throw new Error('Unsupported native model operation')
    if (!params || typeof params !== 'object' || Array.isArray(params))
      throw new Error('Native model parameters are required')
    if (!hasNativeModelReference(params)) throw new Error('A native model reference is required')
    const local = !input.target
    const device = typeof deviceId === 'string' ? deviceId : undefined
    const trace = new ModelRuntimeTrace(method, this.recordDiagnostic)
    return trace.run('request', async () => {
      // Validate remote ownership and the configured destination before reading any model secret.
      const transport = await trace.run('transport-selection', () =>
        local ? this.local : this.remote(input)
      )
      const protocol =
        method === 'runtime.harness_proxy.register' ? 'anthropic-messages' : 'openai-responses'
      const prepared = (await trace.run('materialize', () =>
        this.materialize(params, new Map(), protocol, local, trace)
      )) as Record<string, unknown>
      const secrets = credentialValues(prepared)
      try {
        const response = await trace.run('dispatch', () =>
          local && (method === 'runtime.tasks.create' || method === 'runtime.tasks.send')
            ? this.dispatchLocalTask(method, prepared, device)
            : transport.request(method, prepared, device)
        )
        return await trace.run('response', () => publicRuntimeResponse(response))
      } catch (error) {
        throw privateRuntimeError(error, secrets)
      }
    })
  }

  private async dispatchLocalTask(
    method: 'runtime.tasks.create' | 'runtime.tasks.send',
    params: Record<string, unknown>,
    deviceId?: string
  ) {
    // Native model references bypass DSH. Use its private Owner operations so
    // only a fresh personal task can enroll and a continuation cannot enroll.
    const creating = method === 'runtime.tasks.create'
    const scoped = creating ? this.local.createPersonalTask : this.local.sendPersonalMessage
    const execution = params.executionRequest ?? params.execution_request
    if (
      scoped &&
      execution &&
      typeof execution === 'object' &&
      !Array.isArray(execution) &&
      (!creating || !params.sideSource) &&
      !params.action &&
      !params.requestUserInputResponse &&
      !params.request_user_input_response &&
      params.ephemeral !== true &&
      !params.cloudProjectId &&
      !params.projectId &&
      !params.deliveryId &&
      !params.wegentTeamId &&
      (!params.origin || Object.keys(params.origin).length === 0)
    ) {
      try {
        return await scoped(params)
      } catch (error) {
        // Only an explicit rejection before admission is safe to submit locally.
        const rejected = creating ? 'invalid_sync_admission' : 'invalid_sync_continuation'
        if (
          !(error instanceof HostCapabilityError) ||
          (error.code !== 'sync_account_unavailable' && error.code !== rejected)
        )
          throw error
      }
    }
    return this.local.request(method, params, deviceId)
  }

  private async materialize(
    value: unknown,
    models: NativeModelRequests,
    protocol: ModelApiFormat,
    local: boolean,
    trace: ModelRuntimeTrace,
    key = ''
  ): Promise<unknown> {
    if (!value || typeof value !== 'object') return value
    if (Array.isArray(value))
      return Promise.all(value.map(item => this.materialize(item, models, protocol, local, trace)))
    const record = value as Record<string, unknown>
    if (record.wework_model_kind === 'model-interface') {
      const recordProtocol = modelProtocol(record, protocol)
      const requestedProtocol =
        recordProtocol === 'openai-chat-completions' ||
        record.wework_model_interface === 'openai-chat-completions'
          ? 'openai-chat-completions'
          : recordProtocol
      // The local Executor already owns the runtime-specific registration. Resolve
      // credentials here only when this reference is sent to a different device.
      if (local && key === 'model_config' && requestedProtocol === 'openai-chat-completions') {
        return {
          wework_model_kind: record.wework_model_kind,
          wework_local_model_id: record.wework_local_model_id,
          model_provider: record.model_provider,
          wework_model_interface: requestedProtocol,
          reasoning: record.reasoning,
          service_tier: record.service_tier,
        }
      }
      const config = await this.resolveModel(record, models, requestedProtocol, local, trace)
      return key === 'upstream' ? modelHarnessUpstream(config) : config
    }
    const nextProtocol = modelProtocol(record, protocol)
    // The address identifies the outgoing segment. Only the execution request belongs to the target.
    const target = record.handoffTarget
    const executionProtocol =
      target && typeof target === 'object'
        ? modelProtocol(target as Record<string, unknown>, protocol)
        : nextProtocol
    return Object.fromEntries(
      await Promise.all(
        Object.entries(record).map(async ([name, item]) => [
          name,
          await this.materialize(
            item,
            models,
            name === 'executionRequest' ? executionProtocol : nextProtocol,
            local,
            trace,
            name
          ),
        ])
      )
    )
  }

  private async resolveModel(
    reference: Record<string, unknown>,
    models: NativeModelRequests,
    protocol: ModelApiFormat,
    local: boolean,
    trace: ModelRuntimeTrace
  ): Promise<Record<string, unknown>> {
    const id = reference.wework_local_model_id
    if (typeof id !== 'string') throw new Error('A native model ID is required')
    const cacheKey = JSON.stringify([id, protocol])
    let entry = models.get(cacheKey)
    if (!entry) {
      entry = trace.run('store', () => this.store.runtimeModel(id, protocol))
      models.set(cacheKey, entry)
    }
    const resolved = await entry
    if (
      !resolved ||
      modelInterfaceProviderId(resolved.primary.model.id) !== reference.model_provider
    )
      throw new Error('The selected native model is unavailable; select it again')
    const alternate = resolveModelInterface(resolved.primary, protocol, resolved.connections)
    if (
      protocol === 'openai-chat-completions' &&
      !alternate &&
      (resolved.primary.model.api_format ?? resolved.primary.provider.api_format) !== protocol
    ) {
      throw new Error('The selected Antigravity model has no Chat Completions interface')
    }
    const config = modelInterfaceRunnerConfig(
      resolved.primary,
      resolved.vision,
      alternate ?? undefined
    )
    if (protocol === 'openai-chat-completions') config.wework_model_interface = protocol
    for (const option of ['reasoning', 'service_tier'])
      if (reference[option] != null) config[option] = reference[option]
    if (reference.runtime === 'claude_code' || reference.runnerModelRuntime === 'claude_code') {
      config.runtime = 'claude_code'
      config.runnerModelRuntime = 'claude_code'
    }
    if (local) {
      const proxyUrl = await trace.run('proxy', () =>
        this.resolveProxy(String(config.responses_url), trace)
      )
      if (proxyUrl) config.proxy = { url: proxyUrl }
      if (config.vision_sidecar && typeof config.vision_sidecar === 'object') {
        const sidecar = { ...(config.vision_sidecar as Record<string, unknown>) }
        const sidecarProxy = await trace.run('vision-proxy', () =>
          this.resolveProxy(String(sidecar.request_url), trace)
        )
        if (sidecarProxy) sidecar.proxy = { url: sidecarProxy }
        config.vision_sidecar = sidecar
      }
    }
    return config
  }
}

function credentialValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(credentialValues)
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, item]) =>
    key === 'api_key' && typeof item === 'string'
      ? item && item !== 'dummy'
        ? [item]
        : []
      : credentialValues(item)
  )
}

/** Credentials are fields in runtime configuration, not substrings of public task data. */
function publicRuntimeResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicRuntimeResponse)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'api_key' ? '[redacted]' : publicRuntimeResponse(item),
    ])
  )
}

/** Retain diagnostics and error codes while removing credentials from the entire cause chain. */
function privateRuntimeError(error: unknown, secrets: string[]): Error {
  const safe = new Error(
    redactPrivateValues(error instanceof Error ? error.message : String(error), secrets) as string
  )
  if (error instanceof Error) {
    safe.name = error.name
    safe.stack = redactPrivateValues(error.stack, secrets) as string | undefined
    if (error.cause !== undefined) safe.cause = privateRuntimeError(error.cause, secrets)
    Object.assign(safe, redactPrivateValues({ ...error }, secrets))
  }
  return safe
}

function redactPrivateValues(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string')
    return secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value)
  if (Array.isArray(value)) return value.map(item => redactPrivateValues(item, secrets))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactPrivateValues(item, secrets)])
  )
}
