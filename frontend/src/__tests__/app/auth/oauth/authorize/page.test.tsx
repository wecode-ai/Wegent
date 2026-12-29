// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, render, screen, waitFor } from '@testing-library/react'

import Page from '@/app/auth/oauth/authorize/page'
import { OAuthAuthorizationRequest, oauthAuthorizationApis } from '@/apis/oauthProvider'
import zh from '@/i18n/locales/zh-CN/common.json'
import en from '@/i18n/locales/en/common.json'
import { POST_LOGIN_REDIRECT_KEY } from '@/features/login/constants'

const mockReplace = jest.fn()
let mockCopy = zh.auth.oauth_authorize
const mockTranslate = (key: string) =>
  mockCopy[key.split('.').at(-1) as keyof typeof mockCopy] ?? key
let mockRequestId = 'request-123'
let mockUserState: {
  user: { user_name: string } | null
  isLoading: boolean
} = {
  user: { user_name: 'alice' },
  isLoading: false,
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => new URLSearchParams(`request_id=${mockRequestId}`),
}))

jest.mock('@/features/common/UserContext', () => ({
  UserProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useUser: () => mockUserState,
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockTranslate }),
}))

jest.mock('@/apis/oauthProvider', () => ({
  oauthAuthorizationApis: {
    getRequest: jest.fn(),
    approve: jest.fn(),
    deny: jest.fn(),
  },
}))

const mockedAuthorizationApis = oauthAuthorizationApis as jest.Mocked<typeof oauthAuthorizationApis>

describe('OAuth authorization page', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCopy = zh.auth.oauth_authorize
    sessionStorage.clear()
    window.history.replaceState({}, '', '/auth/oauth/authorize?request_id=request-123')
    mockRequestId = 'request-123'
    mockUserState = {
      user: { user_name: 'alice' },
      isLoading: false,
    }
    mockedAuthorizationApis.getRequest.mockResolvedValue({
      request_id: 'request-123',
      client_name: 'External App',
      client_id: 'wgo_client',
      scope: 'userinfo.read',
      redirect_uri: 'https://client.example/callback',
    })
  })

  it('returns to the app without asking again for an active grant', async () => {
    mockRequestId = 'model_returning'
    mockedAuthorizationApis.getRequest.mockResolvedValueOnce({
      request_id: mockRequestId,
      client_id: 'test',
      client_name: 'Capsule',
      scope: 'userinfo.read models.invoke',
      redirect_uri: 'https://client.example/callback',
      redirect_url: '#returned',
    })
    render(<Page />)
    await waitFor(() => expect(window.location.hash).toBe('#returned'))
    expect(screen.queryByTestId('oauth-authorize-approve')).not.toBeInTheDocument()
    expect(mockedAuthorizationApis.approve).not.toHaveBeenCalled()
  })

  it('discloses email only for identity-only authorization and shows the return URL', async () => {
    render(<Page />)

    expect(await screen.findByText('External App')).toBeInTheDocument()
    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByRole('listitem')).toHaveTextContent('读取你的用户 ID、用户名和邮箱')
    expect(screen.getByText('https://client.example/callback')).toBeInTheDocument()
    expect(screen.getByText(mockCopy.boundary)).toBeInTheDocument()
    expect(screen.getByTestId('oauth-authorize-approve')).toBeEnabled()
    expect(screen.getByTestId('oauth-authorize-deny')).toBeEnabled()
  })

  it.each([
    [zh.auth.oauth_authorize, '读取你的用户 ID 和用户名', '消耗你的模型额度'],
    [en.auth.oauth_authorize, 'Read your user ID and username', 'use your model quota'],
  ] as const)(
    'explains identity and quota separately in the selected language (#%#)',
    async (copy, identity, quota) => {
      mockCopy = copy
      mockRequestId = 'model_123'
      mockedAuthorizationApis.getRequest.mockResolvedValueOnce({
        request_id: mockRequestId,
        client_name: 'Memory Capsule',
        client_id: 'wgo_client',
        scope: 'userinfo.read models.invoke',
        redirect_uri: 'https://client.example/callback',
      })

      render(<Page />)

      const items = await screen.findAllByRole('listitem')
      expect(items).toHaveLength(2)
      expect(items[0]).toHaveTextContent(identity)
      expect(items[1]).toHaveTextContent(quota)
      expect(screen.getByRole('main')).not.toHaveTextContent(
        /userinfo\.read|models\.invoke|邮箱|email/i
      )
      expect(screen.getByText(copy.model_boundary)).toBeInTheDocument()
    }
  )

  it('preserves the authorization request when login is required', async () => {
    mockUserState = { user: null, isLoading: false }

    render(<Page />)

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith(
        '/login?redirect=%2Fauth%2Foauth%2Fauthorize%3Frequest_id%3Drequest-123'
      )
    })
    expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBe(
      '/auth/oauth/authorize?request_id=request-123'
    )
    expect(mockedAuthorizationApis.getRequest).not.toHaveBeenCalled()
  })

  it('ignores stale request responses after the request ID changes', async () => {
    let resolveFirstRequest!: (value: OAuthAuthorizationRequest) => void
    mockedAuthorizationApis.getRequest
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstRequest = resolve
          })
      )
      .mockResolvedValueOnce({
        request_id: 'request-456',
        client_name: 'Current App',
        client_id: 'wgo_current',
        scope: 'userinfo.read',
        redirect_uri: 'https://current.example/callback',
      })

    const { rerender } = render(<Page />)
    await waitFor(() => {
      expect(mockedAuthorizationApis.getRequest).toHaveBeenCalledWith('request-123')
    })

    mockRequestId = 'request-456'
    rerender(<Page />)

    expect(await screen.findByText('Current App')).toBeInTheDocument()
    await act(async () => {
      resolveFirstRequest({
        request_id: 'request-123',
        client_name: 'Stale App',
        client_id: 'wgo_stale',
        scope: 'userinfo.read',
        redirect_uri: 'https://stale.example/callback',
      })
    })

    expect(screen.queryByText('Stale App')).not.toBeInTheDocument()
    expect(screen.getByText('Current App')).toBeInTheDocument()
  })
})
