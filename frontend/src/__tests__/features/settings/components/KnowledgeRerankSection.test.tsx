// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { getKnowledgeRerankOptions } from '@/apis/knowledge'
import { KnowledgeRerankSection } from '@/features/settings/components/KnowledgeRerankSection'
import type { TeamKnowledgeRerankPolicy } from '@/types/api'

jest.mock('@/apis/knowledge', () => ({
  getKnowledgeRerankOptions: jest.fn(),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const mockedOptions = getKnowledgeRerankOptions as jest.MockedFunction<
  typeof getKnowledgeRerankOptions
>

describe('KnowledgeRerankSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedOptions.mockResolvedValue({
      system_enabled: true,
      default_model: {
        id: 11,
        name: 'rerank-a',
        namespace: 'default',
        display_name: 'Rerank A',
      },
      default_model_valid: true,
      models: [
        {
          id: 11,
          name: 'rerank-a',
          namespace: 'default',
          display_name: 'Rerank A',
        },
      ],
    })
  })

  it('loads trusted models lazily and emits inherit, disabled and override drafts', async () => {
    const onChange = jest.fn()
    const policy: TeamKnowledgeRerankPolicy = { mode: 'inherit', modelRef: null }
    render(<KnowledgeRerankSection policy={policy} onChange={onChange} />)
    expect(mockedOptions).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('team-knowledge-rerank-toggle'))
    await screen.findByTestId('team-knowledge-rerank-mode')
    expect(screen.getByText('team.knowledge_rerank.inherits_model')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('team-knowledge-rerank-mode'), {
      target: { value: 'disabled' },
    })
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'disabled', modelRef: null })

    fireEvent.change(screen.getByTestId('team-knowledge-rerank-mode'), {
      target: { value: 'override' },
    })
    expect(onChange).toHaveBeenLastCalledWith({
      mode: 'override',
      modelRef: { name: 'rerank-a', namespace: 'default' },
    })
  })

  it('retries options loading and preserves an unavailable stored model', async () => {
    mockedOptions.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      system_enabled: false,
      default_model: null,
      default_model_valid: false,
      models: [],
    })
    const onChange = jest.fn()
    render(
      <KnowledgeRerankSection
        policy={{
          mode: 'override',
          modelRef: { name: 'removed-model', namespace: 'default' },
        }}
        onChange={onChange}
      />
    )
    fireEvent.click(screen.getByTestId('team-knowledge-rerank-toggle'))
    await screen.findByTestId('team-knowledge-rerank-retry')
    fireEvent.click(screen.getByTestId('team-knowledge-rerank-retry'))
    await waitFor(() =>
      expect(screen.getByTestId('team-knowledge-rerank-model')).toHaveValue('default/removed-model')
    )
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByText('team.knowledge_rerank.stored_unavailable')).toBeInTheDocument()
  })
})
