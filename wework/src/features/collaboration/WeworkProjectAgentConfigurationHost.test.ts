import { expect, it, vi } from 'vitest'
import { createAgentResourceApi } from '@/api/agentResources'
import type { HttpClient } from '@/api/http'
import { createWeworkProjectAgentConfigurationHost } from './WeworkProjectAgentConfigurationHost'

it('keeps the selected ACP device, provider instance and model through cloud Team creation', async () => {
  const executionPolicy = { mode: 'fixed', environment_id: 'device-1' } as const
  const modelPolicy = {
    mode: 'fixed',
    model: {
      runtime: 'acp',
      provider: 'acp-opencode',
      model_id: 'test-model',
      source: 'native',
    },
  } as const
  const post = vi.fn().mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce({ id: 2 })
  const get = vi.fn().mockResolvedValue({
    id: 2,
    name: 'agent',
    displayName: 'OpenCode reviewer',
    bots: [{ role: 'leader', bot: { id: 1, shell_name: 'ACP', system_prompt: 'Review changes' } }],
  })
  const host = createWeworkProjectAgentConfigurationHost(
    createAgentResourceApi({ get, post } as unknown as HttpClient)
  )

  await host.createTemplateAgent!(
    {
      key: 'reviewer',
      name: 'OpenCode reviewer',
      runtime: 'acp',
      systemPrompt: 'Review changes',
      capabilityDescription: '',
    },
    'default',
    { executionPolicy, modelPolicy }
  )

  expect(post).toHaveBeenCalledWith(
    '/bots',
    expect.objectContaining({
      shell_name: 'ACP',
      execution_policy: executionPolicy,
      model_policy: modelPolicy,
    })
  )
  await expect(host.readTemplateAgent!(2)).resolves.toMatchObject({
    name: 'OpenCode reviewer',
    runtime: 'acp',
    systemPrompt: 'Review changes',
  })
})
