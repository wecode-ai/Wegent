import type { UnifiedModel } from '@wegent/chat-core/models'
import { describe, expect, it } from 'vitest'
import { groupModelsByFamily, inferModelFamily } from './model-ui'

const cloudGeminiChatModel: UnifiedModel = {
  name: 'gemini-4-hydrogen-openai(公网)',
  type: 'public',
  namespace: 'default',
  resourceUserId: 0,
  displayName: 'Gemini-4-Hydrogen-OpenAI',
  modelId: 'gemini-4-hydrogen',
  provider: 'openai',
  runtime: { family: 'openai', provider: 'openai' },
  config: { protocol: 'openai-chat-completions' },
}

describe('groupModelsByFamily', () => {
  it('keeps executable Gemini-named models in the model list', () => {
    expect(inferModelFamily(cloudGeminiChatModel)).toBe('gemini')

    const groups = groupModelsByFamily([cloudGeminiChatModel])

    expect(groups).toHaveLength(1)
    expect(groups[0].config).toEqual(
      expect.objectContaining({ id: 'gemini', label: 'Gemini' })
    )
    expect(groups[0].models).toEqual([cloudGeminiChatModel])
  })
})
