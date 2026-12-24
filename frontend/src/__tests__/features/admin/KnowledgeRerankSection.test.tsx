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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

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

    const modelA = screen.getByRole('checkbox', {
      name: 'Rerank A (default/rerank-a)',
    })
    const modelB = screen.getByRole('checkbox', {
      name: 'Rerank B (default/rerank-b)',
    })
    expect(modelB).toBeDisabled()
    fireEvent.click(screen.getByTestId('knowledge-rerank-enabled'))
    fireEvent.click(modelA)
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

  it('disables policy controls while saving and restores them after success', async () => {
    const update = deferred<KnowledgeRerankPolicyResponse>()
    mockedAdminApis.updateKnowledgeRerankPolicy.mockReturnValueOnce(update.promise)

    render(<KnowledgeRerankSection />)
    fireEvent.click(screen.getByTestId('knowledge-rerank-toggle'))
    await screen.findByTestId('knowledge-rerank-enabled')

    const enabledSwitch = screen.getByTestId('knowledge-rerank-enabled')
    const defaultSelect = screen.getByTestId('knowledge-rerank-default-model')
    const modelA = screen.getByRole('checkbox', {
      name: 'Rerank A (default/rerank-a)',
    })
    const modelB = screen.getByRole('checkbox', {
      name: 'Rerank B (default/rerank-b)',
    })
    fireEvent.click(modelA)
    fireEvent.change(defaultSelect, {
      target: { value: '11:default:rerank-a' },
    })
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))
    await waitFor(() =>
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledTimes(1)
    )

    expect(enabledSwitch).toBeDisabled()
    expect(defaultSelect).toBeDisabled()
    expect(modelA).toBeDisabled()
    expect(modelB).toBeDisabled()

    update.resolve({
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
    await waitFor(() => expect(enabledSwitch).not.toBeDisabled())
    expect(defaultSelect).not.toBeDisabled()
    expect(modelA).not.toBeDisabled()
    expect(modelA).toBeChecked()
    expect(modelB).toBeDisabled()
  })

  it('keeps selections after a save failure so the user can retry', async () => {
    const update = deferred<KnowledgeRerankPolicyResponse>()
    mockedAdminApis.updateKnowledgeRerankPolicy
      .mockReturnValueOnce(update.promise)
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

    const enabledSwitch = screen.getByTestId('knowledge-rerank-enabled')
    const defaultSelect = screen.getByTestId('knowledge-rerank-default-model')
    const modelA = screen.getByRole('checkbox', {
      name: 'Rerank A (default/rerank-a)',
    })
    fireEvent.click(modelA)
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))
    await waitFor(() =>
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledTimes(1)
    )

    expect(enabledSwitch).toBeDisabled()
    expect(defaultSelect).toBeDisabled()
    expect(modelA).toBeDisabled()

    update.reject(new Error('conflict'))
    await waitFor(() => expect(modelA).not.toBeDisabled())
    expect(enabledSwitch).not.toBeDisabled()
    expect(defaultSelect).not.toBeDisabled()
    expect(modelA).toBeChecked()
    fireEvent.click(screen.getByTestId('save-knowledge-rerank-policy'))
    await waitFor(() =>
      expect(mockedAdminApis.updateKnowledgeRerankPolicy).toHaveBeenCalledTimes(2)
    )
  })
})
