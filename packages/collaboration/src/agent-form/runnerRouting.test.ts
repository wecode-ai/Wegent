import { describe, expect, it } from 'vitest'
import {
  cloudRunnerModels,
  policyModels,
  resolveRunnerSelection,
  runnerModelKey,
  type RunnerEnvironment,
} from './runnerRouting'

const cloudModels = cloudRunnerModels([
  {
    name: 'cloud-x',
    type: 'public',
    provider: 'openai',
    modelId: 'x',
    namespace: 'default',
    resourceUserId: 0,
    config: { protocol: 'openai-responses', api_key: 'must-not-be-copied' },
  },
])

const model = { runtime: 'codex' as const, provider: 'openai', model_id: 'x' }
const environment = (id: string, provider = 'openai'): RunnerEnvironment => ({
  id,
  device_key: id,
  name: id,
  owner_type: 'user',
  owner_id: '1',
  status: 'offline',
  project_authorized: true,
  models: [
    {
      ...model,
      provider,
      label: 'X',
      local_model_id: 'native-x',
      is_default: true,
      account_label: 'Runner account',
    },
  ],
})
const environments = [environment('a'), environment('b', 'other')]

describe('runner routing', () => {
  it('requires an explicit recovery choice after a bound-runner conflict', () => {
    const input = {
      environments: [environment('a'), environment('b')],
      runtime: 'codex' as const,
      executionPolicy: { mode: 'fixed', environment_id: 'b' } as const,
      modelPolicy: { mode: 'fixed', model } as const,
      boundEnvironmentId: 'a',
    }
    expect(() => resolveRunnerSelection(input)).toThrow('ISSUE_RUNNER_CONFLICT')
    const selection = { recovery_from_environment_id: 'a' }
    const recovered = resolveRunnerSelection({ ...input, selection })
    expect(recovered.candidates.map(item => item.id)).toEqual(['b'])
    expect(recovered.recovery_from_environment_id).toBe('a')
    expect(() => resolveRunnerSelection({ ...input, selection, automatic: true })).toThrow(
      'ISSUE_RUNNER_CONFLICT'
    )
    expect(() =>
      resolveRunnerSelection({
        ...input,
        selection: { recovery_from_environment_id: 'stale' },
      })
    ).toThrow('ISSUE_RUNNER_CONFLICT')
  })
  it('offers cloud models to both native runtimes through the executor protocol bridge', () => {
    expect(cloudModels.map(model => model.runtime)).toEqual(['codex', 'claude_code'])
    expect(cloudModels[0].label).toBe('cloud-x')
    expect(JSON.stringify(cloudModels)).not.toContain('must-not-be-copied')
  })
  it('distinguishes cloud routes with the same display name without changing their identity', () => {
    const model = {
      type: 'public' as const,
      namespace: 'default',
      resourceUserId: 0,
      modelId: 'deepseek-flash',
      displayName: 'DeepSeek-V4.1-Flash',
      config: { protocol: 'openai-responses' },
    }
    const routes = cloudRunnerModels([
      { ...model, name: 'deepseek-flash-responses(公网)' },
      { ...model, name: 'private-route', config: { ...model.config, ui: { region: 'intranet' } } },
      { ...model, name: 'overseas-route', displayName: '海外:DeepSeek-V4.1-Flash' },
      {
        ...model,
        name: 'configured',
        config: { ...model.config, ui: { region: 'public', modelLabel: '公网：DeepSeek' } },
      },
      { ...model, name: 'unclassified' },
    ])
    const options = policyModels([], 'codex', { mode: 'project_pool' }, routes)
    expect(options.map(option => [option.label, option.cloud_model?.name])).toEqual([
      ['公网:DeepSeek-V4.1-Flash', 'deepseek-flash-responses(公网)'],
      ['内网:DeepSeek-V4.1-Flash', 'private-route'],
      ['海外:DeepSeek-V4.1-Flash', 'overseas-route'],
      ['公网:DeepSeek', 'configured'],
      ['DeepSeek-V4.1-Flash', 'unclassified'],
    ])
  })
  it('keeps native models distinct by stable provider identity', () => {
    const models = policyModels(environments, 'codex', {
      mode: 'fixed',
      environment_id: 'a',
    })
    expect(models).toHaveLength(1)
    expect(models[0].environments).toEqual(['a · Runner account'])
  })
  for (const mode of ['fixed', 'project_pool', 'user_select'] as const) {
    for (const modelMode of ['fixed', 'user_select'] as const) {
      it(`resolves ${mode}/${modelMode} even when the runner is offline`, () => {
        const result = resolveRunnerSelection({
          environments,
          runtime: 'codex',
          executionPolicy: mode === 'fixed' ? { mode, environment_id: 'a' } : { mode },
          modelPolicy: modelMode === 'fixed' ? { mode: modelMode, model } : { mode: modelMode },
          selection: {
            ...(mode === 'user_select'
              ? {
                  execution_policy: {
                    mode: 'fixed',
                    environment_id: 'a',
                  } as const,
                }
              : {}),
            ...(modelMode === 'user_select' ? { model } : {}),
          },
        })
        expect(result.candidates.map(item => item.id)).toEqual(['a'])
      })
    }
  }
  it('accepts a native model for a deferred Agent only after the caller chooses a fixed environment', () => {
    const input = {
      environments,
      runtime: 'codex' as const,
      executionPolicy: { mode: 'user_select' as const },
      modelPolicy: { mode: 'user_select' as const },
      selection: {
        model: { ...model, source: 'native' as const },
        execution_policy: { mode: 'fixed' as const, environment_id: 'a' },
      },
    }
    expect(resolveRunnerSelection(input).candidates.map(item => item.id)).toEqual(['a'])
    expect(() =>
      resolveRunnerSelection({
        ...input,
        selection: {
          ...input.selection,
          execution_policy: { mode: 'project_pool' },
        },
      })
    ).toThrow('RUNNER_MODEL_UNAVAILABLE')
  })
  it('limits deferred routing to project devices even with an offline personal default', () => {
    const online = { ...environment('project'), status: 'online' as const }
    const result = resolveRunnerSelection({
      cloudModels,
      selection: { model: cloudModels[0] },
      environments: [{ ...environment('personal'), project_authorized: false }, online],
      runtime: 'codex',
      executionPolicy: { mode: 'user_select' },
      modelPolicy: { mode: 'user_select' },
      defaultEnvironmentId: 'personal',
    })
    expect(result.execution_policy).toEqual({ mode: 'project_pool' })
    expect(result.candidates).toEqual([online])
    expect(result.model.model_id).toBe('x')
  })
  it('fills only the missing choice when delegating', () => {
    const input = {
      environments,
      runtime: 'codex' as const,
      executionPolicy: { mode: 'user_select' as const },
      modelPolicy: { mode: 'user_select' as const },
    }
    const fixed = { mode: 'fixed' as const, environment_id: 'b' }
    const deviceOnly = resolveRunnerSelection({ ...input, selection: { execution_policy: fixed } })
    expect(deviceOnly.execution_policy).toEqual(fixed)
    expect(deviceOnly.model.provider).toBe('other')
    const modelOnly = resolveRunnerSelection({ ...input, selection: { model } })
    expect(modelOnly.execution_policy.mode).toBe('project_pool')
    expect(modelOnly.candidates.map(item => item.id)).toEqual(['a'])
  })
  it('never moves a bound Issue when the personal default changes', () => {
    expect(
      resolveRunnerSelection({
        environments,
        runtime: 'codex',
        executionPolicy: { mode: 'user_select' },
        modelPolicy: { mode: 'fixed', model },
        boundEnvironmentId: 'a',
        defaultEnvironmentId: 'b',
      }).candidates[0].id
    ).toBe('a')
  })
  it.each(['native', undefined] as const)(
    'does not infer a %s local account from matching identifiers',
    source => {
      const local = environment('local')
      local.models[0].source = source
      expect(() =>
        resolveRunnerSelection({
          environments: [environment('legacy'), local],
          runtime: 'codex',
          executionPolicy: { mode: 'user_select' },
          modelPolicy: { mode: 'user_select' },
        })
      ).toThrow('RUNNER_MODEL_REQUIRED')
    }
  )
  it('does not infer a device-local ACP instance from a pool', () => {
    const device = environment('a')
    device.models[0].runtime = 'acp'
    expect(() =>
      resolveRunnerSelection({
        environments: [device],
        runtime: 'acp',
        executionPolicy: { mode: 'user_select' },
        modelPolicy: { mode: 'user_select' },
      })
    ).toThrow('RUNNER_MODEL_REQUIRED')
  })
  it('requires explicit choices for automation and for inconsistent pool defaults', () => {
    const input = {
      environments,
      runtime: 'codex' as const,
      executionPolicy: { mode: 'project_pool' } as const,
      modelPolicy: { mode: 'user_select' } as const,
    }
    expect(() => resolveRunnerSelection(input)).toThrow('RUNNER_MODEL_REQUIRED')
    expect(() =>
      resolveRunnerSelection({
        ...input,
        automatic: true,
        executionPolicy: { mode: 'user_select' },
        defaultEnvironmentId: 'a',
      })
    ).toThrow('AUTOMATION_RUNNER_REQUIRED')
    expect(() =>
      resolveRunnerSelection({
        ...input,
        environments: [environment('a'), environment('b')],
      })
    ).toThrow('RUNNER_MODEL_REQUIRED')
  })
  it('rejects an environment switch that no longer supports the fixed model', () => {
    expect(() =>
      resolveRunnerSelection({
        environments,
        runtime: 'codex',
        executionPolicy: { mode: 'fixed', environment_id: 'b' },
        modelPolicy: { mode: 'fixed', model },
      })
    ).toThrow('RUNNER_MODEL_UNAVAILABLE')
  })

  it('uses cloud catalogs for automatic and deferred policies, and adds fixed runner models', () => {
    expect(cloudModels).toHaveLength(2)
    for (const mode of ['project_pool', 'user_select'] as const) {
      expect(policyModels(environments, 'codex', { mode }, cloudModels)).toEqual(
        cloudModels
          .filter(item => item.runtime === 'codex')
          .map(item => ({ ...item, environments: [] }))
      )
    }
    const fixed = policyModels(
      environments,
      'codex',
      { mode: 'fixed', environment_id: 'a' },
      cloudModels
    )
    expect(fixed.map(item => item.source ?? 'native')).toEqual(['cloud', 'native'])
    expect(JSON.stringify(fixed)).not.toContain('must-not-be-copied')
    expect(runnerModelKey(fixed[0])).not.toBe(runnerModelKey(fixed[1]))
  })

  for (const mode of ['fixed', 'project_pool', 'user_select'] as const) {
    for (const modelMode of ['fixed', 'user_select'] as const) {
      it(`executes a cloud model for ${mode}/${modelMode} without native model configuration`, () => {
        const selectedModel = cloudModels[0]
        const result = resolveRunnerSelection({
          environments: [{ ...environment('a'), models: [], runtimes: ['codex'] }],
          cloudModels,
          runtime: 'codex',
          executionPolicy: mode === 'fixed' ? { mode, environment_id: 'a' } : { mode },
          modelPolicy:
            modelMode === 'fixed' ? { mode: modelMode, model: selectedModel } : { mode: modelMode },
          selection: {
            ...(mode === 'user_select'
              ? {
                  execution_policy: {
                    mode: 'fixed',
                    environment_id: 'a',
                  } as const,
                }
              : {}),
            ...(modelMode === 'user_select' ? { model: selectedModel } : {}),
          },
        })
        expect(result.candidates.map(item => item.id)).toEqual(['a'])
        expect(result.model.source).toBe('cloud')
        expect(result.model.cloud_model?.resource_user_id).toBe(0)
        expect(result.model).not.toHaveProperty('config')
      })
    }
  }

  it('rejects removed cloud authorization and unsupported executor types', () => {
    const input = {
      environments,
      cloudModels,
      runtime: 'codex' as const,
      executionPolicy: { mode: 'project_pool' } as const,
      modelPolicy: { mode: 'fixed', model: cloudModels[0] } as const,
    }
    expect(() =>
      resolveRunnerSelection({
        ...input,
        cloudModels: [],
        modelPolicy: { mode: 'user_select' },
        selection: { model: cloudModels[0] },
      })
    ).toThrow('RUNNER_MODEL_UNAVAILABLE')
    expect(() =>
      resolveRunnerSelection({
        ...input,
        environments: [{ ...environment('a'), models: [], runtimes: ['claude_code'] }],
      })
    ).toThrow('RUNNER_MODEL_UNAVAILABLE')
  })

  it('keeps a saved hidden cloud model outside the discovery catalog', () => {
    const saved = cloudModels.find(item => item.runtime === 'codex')!
    const input = {
      environments: [{ ...environment('a'), models: [], runtimes: ['codex' as const] }],
      cloudModels: [] as typeof cloudModels,
      runtime: 'codex' as const,
      executionPolicy: { mode: 'fixed', environment_id: 'a' } as const,
      modelPolicy: { mode: 'fixed', model: saved } as const,
    }
    const result = resolveRunnerSelection(input)
    expect(result.model.source).toBe('cloud')
    expect(result.model.cloud_model?.name).toBe('cloud-x')
    expect(result.candidates.map(item => item.id)).toEqual(['a'])
    expect(() =>
      resolveRunnerSelection({
        ...input,
        modelPolicy: { mode: 'fixed', model: { ...saved, cloud_model: null } },
      })
    ).toThrow('RUNNER_MODEL_UNAVAILABLE')
  })
})
