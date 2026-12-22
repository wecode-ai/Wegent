// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { ApiError, apiClient } from '@/apis/client'
import { getToken, removeToken } from '@/apis/user'
import { getApiBaseUrl } from '@/lib/runtime-config'

jest.mock('@/apis/user', () => ({
  getToken: jest.fn(() => null),
  removeToken: jest.fn(),
}))

jest.mock('@/config/paths', () => ({
  paths: {
    auth: {
      login: {
        getHref: () => '/login',
      },
    },
  },
}))

jest.mock('@/lib/runtime-config', () => ({
  getApiBaseUrl: jest.fn(() => '/api'),
  fetchRuntimeConfig: jest.fn(),
}))

describe('apiClient', () => {
  const fetchMock = jest.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    global.fetch = fetchMock
    jest.mocked(getToken).mockReturnValue(null)
    jest.mocked(getApiBaseUrl).mockReturnValue('/api')
    jest.mocked(removeToken).mockClear()
  })

  test.each(['account', 'backend'])(
    'keeps the current session after a stale 401 from another %s',
    async change => {
      jest.mocked(getToken).mockReturnValue('original-account')
      let respond!: (response: { status: number; text: () => Promise<string> }) => void
      fetchMock.mockReturnValue(
        new Promise(resolve => {
          respond = resolve
        })
      )
      const pending = apiClient.get('/projects/1/tasks?deletion_scope=status')
      if (change === 'account') jest.mocked(getToken).mockReturnValue('new-account')
      else jest.mocked(getApiBaseUrl).mockReturnValue('/other-api')

      respond({ status: 401, text: async () => '{"detail":"Authentication failed"}' })
      await expect(pending).rejects.toMatchObject({ status: 401 })
      expect(removeToken).not.toHaveBeenCalled()
    }
  )

  test('extracts structured validation error code from detail payload', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: jest.fn().mockResolvedValue(
        JSON.stringify({
          error_code: null,
          detail: {
            error_code: 'DUPLICATE_DOCUMENT_NAMES',
            names: ['same-name.md'],
          },
        })
      ),
    })

    await expect(apiClient.post('/knowledge-bases/1/transfer-documents', {})).rejects.toMatchObject(
      {
        name: 'ApiError',
        message: 'DUPLICATE_DOCUMENT_NAMES',
        status: 400,
        errorCode: 'DUPLICATE_DOCUMENT_NAMES',
      } satisfies Partial<ApiError>
    )
  })

  test('preserves structured capability reference errors for localized messages', async () => {
    const detail = {
      code: 'CAPABILITY_REFERENCE_IN_USE',
      message: "Cannot unbind Shell 'shared-shell' because it is used by Bots",
      referenced_bots: [{ name: '智能体 A' }, { name: '智能体 B' }],
    }
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      text: jest.fn().mockResolvedValue(JSON.stringify({ detail })),
    })

    await expect(apiClient.delete('/resource-library/listings/1/install')).rejects.toMatchObject({
      name: 'ApiError',
      message: detail.message,
      status: 409,
      errorCode: 'CAPABILITY_REFERENCE_IN_USE',
      detail,
    } satisfies Partial<ApiError>)
  })
})
