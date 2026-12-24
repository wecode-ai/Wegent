import { describe, expect, it, vi } from 'vitest'
import { createModelApi } from './model-api'

describe('createModelApi', () => {
  it('defaults the shared catalog to Wework', async () => {
    const client = { get: vi.fn().mockResolvedValue({ data: [] }) }

    await createModelApi(client).listModels()

    expect(client.get).toHaveBeenCalledWith(
      '/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it('allows the web catalog to request frontend models', async () => {
    const client = { get: vi.fn().mockResolvedValue({ data: [] }) }

    await createModelApi(client).listModels({ clientOrigin: 'frontend' })

    expect(client.get).toHaveBeenCalledWith(
      '/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=frontend',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })
})
