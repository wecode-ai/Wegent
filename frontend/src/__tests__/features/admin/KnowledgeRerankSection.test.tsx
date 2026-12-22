// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { adminApis } from '@/apis/admin'
import type { KnowledgeRerankPolicyResponse } from '@/apis/admin'
import { KnowledgeRerankSection } from '@/features/admin/components/KnowledgeRerankSection'

jest.mock('@/apis/admin', () => ({
  adminApis: {
    getKnowledgeRerankPolicy: jest.fn(),
    updateKnowledgeRerankPolicy: jest.fn(),
  },
}))

const toastMock = jest.fn()
jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: toastMock }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const mockedAdminApis = adminApis as jest.Mocked<typeof adminApis>

const policyResponse: KnowledgeRerankPolicyResponse = {
  version: 2,
  enabled: false,
  default_model: null,
  default_model_valid: false,
  approved_models: [],
  available_models: [
    {
      id: 11,
      name: 'rerank-a',
      namespace: 'default',
      display_name: 'Rerank A',
      approved: false,
      approval_valid: false,
      usable: true,
      reason: null,
    },
    {
      id: 12,
      name: 'rerank-b',
      namespace: 'default',
      display_name: 'Rerank B',
      approved: false,
      approval_valid: false,
      usable: false,
      reason: 'changed',
    },
  ],
}

describe('KnowledgeRerankSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedAdminApis.getKnowledgeRerankPolicy.mockResolvedValue(policyResponse)
  })

  it('loads lazily, retries after failure and saves with optimistic version', async () => {
    mockedAdminApis.getKnowledgeRerankPolicy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(policyResponse)
    mockedAdminApis.updateKnowledgeRerankPolicy.mockResolvedValueOnce({
      ...policyResponse,
      version: 3,
      enabled: true,
      default_model: {
        id: 11,
        name: 'rerank-a',
        namespace: 'default',
        display_name: 'Rerank A',
      },
      default_model_valid: true,
      approved_models: [
        {
          id: 11,
          name: 'rerank-a',
          namespace: 'default',
          display_name: 'Rerank A',
          valid: true,
        },
      ],
    })

    render(<KnowledgeRerankSection />)
    expect(mockedAdminApis.getKnowledgeRerankPolicy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('knowledge-rerank-toggle'))
    await screen.findByTestId('knowledge-rerank-retry')
    fireEvent.click(screen.getByTestId('knowledge-rerank-retry'))
    await screen.findByTestId('knowledge-rerank-enabled')

    expect(screen.getByTestId('knowledge-rerank-model-12')).toBeDisabled()
    fireEvent.click(screen.getByTestId('knowledge-rerank-enabled'))
    fireEvent.click(screen.getByTestId('knowledge-rerank-model-11'))
    fireEvent.change(screen.getByTestId('knowledge-rerank-default-model'), {
      target: { value: '11:default:rerank-a' },
    })
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))

    await waitFor(() => {
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledWith({
        enabled: true,
        default_model: { id: 11, name: 'rerank-a', namespace: 'default' },
        approved_models: [{ id: 11, name: 'rerank-a', namespace: 'default' }],
        expected_version: 2,
      })
    })
  })

  it('keeps selections after a save failure so the user can retry', async () => {
    mockedAdminApis.updateKnowledgeRerankPolicy
      .mockRejectedValueOnce(new Error('conflict'))
      .mockResolvedValueOnce({
        ...policyResponse,
        version: 3,
        enabled: false,
        approved_models: [
          {
            id: 11,
            name: 'rerank-a',
            namespace: 'default',
            display_name: 'Rerank A',
            valid: true,
          },
        ],
      })

    render(<KnowledgeRerankSection />)
    fireEvent.click(screen.getByTestId('knowledge-rerank-toggle'))
    await screen.findByTestId('knowledge-rerank-enabled')
    fireEvent.click(screen.getByTestId('knowledge-rerank-model-11'))
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))
    await waitFor(() =>
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledTimes(1)
    )
    expect(screen.getByTestId('knowledge-rerank-model-11')).toBeChecked()
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))
    await waitFor(() =>
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledTimes(2)
    )
  })
})
