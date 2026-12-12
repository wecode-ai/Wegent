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

type NativeModelRequests = Map<string, ReturnType<ModelConfigurationStore['runtimeModel']>>

function modelProtocol(value: Record<string, unknown>, inherited: ModelApiFormat): ModelApiFormat {
  const runtime = value.runtime ?? (value.address as { runtime?: string } | undefined)?.runtime
  if (runtime === 'claude_code') return 'anthropic-messages'
  if (runtime === 'codex') return 'openai-responses'
  return inherited
}

/** Materialize secrets only inside the host, immediately before an existing runtime RPC. */
export class ModelRuntimeRequest {
  constructor(
    private readonly store: ModelConfigurationStore,
    private readonly local: ModelRuntimeTransport,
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
    const trace = new ModelRuntimeTrace(method, this.recordDiagnostic)
    return trace.run('request', async () => {
      // Validate remote ownership and the configured destination before reading any model secret.
      const transport = await trace.run('transport-selection', () =>
        input.target ? this.remote(input) : this.local
      )
      const protocol =
        method === 'runtime.harness_proxy.register' ? 'anthropic-messages' : 'openai-responses'
      const prepared = (await trace.run('materialize', () =>
        this.materialize(params, new Map(), protocol, !input.target, trace)
      )) as Record<string, unknown>
      const secrets = credentialValues(prepared)
      try {
        const response = await trace.run('dispatch', () =>
          transport.request(method, prepared, typeof deviceId === 'string' ? deviceId : undefined)
        )
        return await trace.run('response', () => publicRuntimeResponse(response))
      } catch (error) {
        const safeError = privateRuntimeError(error, secrets)
        // The renderer uses an exact unsupported-method rejection to prove
        // that an older executor did not dispatch the keyed fork.
        if (
          method === 'runtime.tasks.fork_at_turn_keyed' &&
          'code' in safeError &&
          (safeError.code === 'unsupported_method' || safeError.code === 'runtime_rpc_failed') &&
          !('retryable' in safeError && safeError.retryable === true)
        ) {
          throw new HostCapabilityError(safeError.code, safeError.message)
        }
        throw safeError
      }
    })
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
      const config = await this.resolveModel(record, models, protocol, local, trace)
      return key === 'upstream' ? modelHarnessUpstream(config) : config
    }
    const nextProtocol = modelProtocol(record, protocol)
    return Object.fromEntries(
      await Promise.all(
        Object.entries(record).map(async ([name, item]) => [
          name,
          await this.materialize(item, models, nextProtocol, local, trace, name),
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
    const config = modelInterfaceRunnerConfig(
      resolved.primary,
      resolved.vision,
      alternate ?? undefined
    )
    for (const option of ['reasoning', 'service_tier'])
      if (reference[option] != null) config[option] = reference[option]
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
