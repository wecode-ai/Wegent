// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { oauthClientAdminApis, oauthClientApis, modelDelegationApis } from '@/apis/oauthProvider'
import { AuthorizedApps } from '@/features/settings/components/ModelDelegation'
import OAuthClientManagement from '@/features/settings/components/OAuthClientManagement'

let mockUser: { id: number } | null = { id: 12 }
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: mockUser }) }))
const mockToast = jest.fn()
const mockTranslate = (key: string) => key

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockTranslate }),
}))

jest.mock('@/apis/oauthProvider', () => ({
  modelDelegationApis: {
    review: jest.fn(),
    history: jest.fn(),
    revoke: jest.fn(),
    reviews: jest.fn(),
    grants: jest.fn(),
    apply: jest.fn(),
  },
  oauthClientApis: {
    catalog: jest.fn(),
    details: jest.fn(),
    getOAuthClients: jest.fn(),
    createOAuthClient: jest.fn(),
    updateOAuthClient: jest.fn(),
    rotateOAuthClientSecret: jest.fn(),
    deleteOAuthClient: jest.fn(),
  },
  oauthClientAdminApis: {
    getOAuthClients: jest.fn(),
    updateOAuthClient: jest.fn(),
    deleteOAuthClient: jest.fn(),
  },
}))

const mockedOAuthClientApis = oauthClientApis as jest.Mocked<typeof oauthClientApis>
const mockedOAuthClientAdminApis = oauthClientAdminApis as jest.Mocked<typeof oauthClientAdminApis>

const client = {
  id: 8,
  owner_user_id: 12,
  owner_user_name: 'developer',
  name: 'External App',
  namespace: 'system',
  client_id: 'wgo_client',
  client_type: 'confidential' as const,
  redirect_uris: ['https://client.example/callback'],
  description: '',
  is_active: true,
  created_at: '2026-08-20T00:00:00Z',
  updated_at: '2026-08-20T00:00:00Z',
  client_secret: null,
}

describe('OAuthClientManagement', () => {
  beforeEach(() => {
    mockUser = { id: 12 }
    jest.resetAllMocks()
    jest.mocked(modelDelegationApis).review.mockResolvedValue({
      id: 1,
      owner_id: 12,
      owner: 'developer',
      client_kind_id: 0,
      name: '',
      purpose: 'test',
      status: 'approved',
      version: 'abc',
    })
    mockedOAuthClientApis.details.mockResolvedValue(client)
  })

  it('keeps review failure local and only loads grants when requested', async () => {
    mockedOAuthClientApis.catalog.mockResolvedValue({ next: null, items: [client] })
    const api = jest.mocked(modelDelegationApis)
    api.review.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(null)
    api.grants
      .mockResolvedValueOnce({ items: [], next: 25 })
      .mockResolvedValueOnce({ items: [], next: null })
    const view = render(<OAuthClientManagement />)
    await screen.findByTestId('oauth-client-card-8')
    expect(api.reviews).not.toHaveBeenCalled()
    expect(screen.queryByTestId('oauth-client-create-button')).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('delegation.failed')
    expect(screen.getByTestId('oauth-client-card-8')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('oauth-refresh'))
    expect(await screen.findByTestId('oauth-apply')).toBeDisabled()
    expect(api.grants).not.toHaveBeenCalled()
    view.unmount()
    render(<AuthorizedApps />)
    expect(mockedOAuthClientApis.catalog).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('delegation.empty_page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('oauth-page-next'))
    await waitFor(() => expect(api.grants).toHaveBeenLastCalledWith(25))
    expect(await screen.findByTestId('oauth-page-previous')).toBeEnabled()
    expect(screen.queryByTestId('oauth-page-next')).not.toBeInTheDocument()
  })

  it('renders registered clients and enables creation', async () => {
    mockedOAuthClientApis.catalog.mockResolvedValue({
      next: null,
      items: [client],
    })

    render(<OAuthClientManagement />)

    expect(await screen.findByTestId('oauth-client-card-8')).toBeInTheDocument()
    expect(screen.getByText('External App')).toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-create-button')).toBeEnabled()
    expect(mockedOAuthClientApis.details).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('oauth-select-8'))
    expect(await screen.findByText('oauth_clients.client_id')).toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-id-8')).toHaveTextContent('wgo_client')
    expect(screen.getByTestId('oauth-client-delete-8')).toHaveAttribute(
      'aria-label',
      'common:actions.delete'
    )
  })

  it('scopes the model request to the selected app and loads it only on demand', async () => {
    mockedOAuthClientApis.catalog.mockResolvedValue({ items: [client], next: null })
    const api = jest.mocked(modelDelegationApis)
    render(<OAuthClientManagement />)
    fireEvent.click(await screen.findByTestId('oauth-select-8'))
    fireEvent.click(await screen.findByTestId('oauth-security'))
    expect(await screen.findByText(client.redirect_uris[0])).toBeVisible()
    expect(api.review).toHaveBeenCalledTimes(1)
    api.review.mockResolvedValue(null)
    api.apply.mockResolvedValue({})
    fireEvent.click(screen.getByTestId('oauth-reviews'))
    fireEvent.change(await screen.findByTestId('oauth-purpose'), {
      target: { value: 'test draft' },
    })
    fireEvent.click(screen.getByTestId('oauth-apply'))
    await waitFor(() => expect(api.review).toHaveBeenCalledTimes(3))
    expect(api.apply).toHaveBeenCalledWith(client.id, 'test draft')
    expect(api.grants).not.toHaveBeenCalled()
  })

  it('requests only personal grants and requires confirmation to withdraw', async () => {
    const api = jest.mocked(modelDelegationApis)
    api.grants
      .mockResolvedValueOnce({
        items: [{ id: 88, name: client.name, developer: 'dev', expires: '2027-01-01' }],
        next: null,
      })
      .mockResolvedValue({ items: [], next: null })
    render(<AuthorizedApps />)
    fireEvent.click(await screen.findByTestId('oauth-revoke-88'))
    expect(api.revoke).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('oauth-revoke-confirm'))
    expect(await screen.findByText('delegation.empty')).toBeVisible()
    expect(api.revoke).toHaveBeenCalledWith(88)
    expect(api.review).not.toHaveBeenCalled()
    expect(api.history).not.toHaveBeenCalled()
    expect(mockedOAuthClientApis.catalog).not.toHaveBeenCalled()
  })

  it('does not issue requests without an account or expose old grants on account change', async () => {
    const api = jest.mocked(modelDelegationApis)
    mockUser = null
    const view = render(<AuthorizedApps />)
    expect(api.grants).not.toHaveBeenCalled()
    api.grants
      .mockResolvedValueOnce({
        items: [{ id: 88, name: client.name, developer: 'dev', expires: '2027-01-01' }],
        next: null,
      })
      .mockResolvedValueOnce({ items: [], next: null })
    mockUser = { id: 8 }
    view.rerender(<AuthorizedApps />)
    await screen.findByTestId('oauth-revoke-88')
    mockUser = { id: 9 }
    view.rerender(<AuthorizedApps />)
    expect(screen.queryByTestId('oauth-revoke-88')).not.toBeInTheDocument()
    await screen.findByText('delegation.empty')
    expect(api.grants).toHaveBeenCalledTimes(2)
  })

  it('opens client creation without preconfigured signing resources', async () => {
    mockedOAuthClientApis.catalog.mockResolvedValue({ next: null, items: [] })

    render(<OAuthClientManagement />)

    expect(await screen.findByText('oauth_clients.empty')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('oauth-client-create-button'))
    expect(screen.getByText('oauth_clients.create_title')).toBeInTheDocument()
    expect(screen.queryByTestId('oauth-client-issuer')).not.toBeInTheDocument()
  })

  it('shows the client ID after creating a public client', async () => {
    mockedOAuthClientApis.catalog.mockResolvedValue({ next: null, items: [] })
    mockedOAuthClientApis.createOAuthClient.mockResolvedValue({
      ...client,
      id: 9,
      client_id: 'wgo_public_client',
      client_type: 'public',
      client_secret: null,
    })

    render(<OAuthClientManagement />)

    await screen.findByText('oauth_clients.empty')
    fireEvent.click(screen.getByTestId('oauth-client-create-button'))
    fireEvent.change(screen.getByTestId('oauth-client-name'), {
      target: { value: 'Public App' },
    })
    fireEvent.change(screen.getByTestId('oauth-client-redirect-uris'), {
      target: { value: 'http://127.0.0.1:8765/callback' },
    })
    fireEvent.click(screen.getByTestId('oauth-client-save'))

    await waitFor(() => {
      expect(mockedOAuthClientApis.createOAuthClient).toHaveBeenCalledWith(
        expect.objectContaining({
          client_type: 'public',
        })
      )
    })

    expect(await screen.findByTestId('oauth-client-copy-client-id')).toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-copy-client-id')).toHaveAttribute(
      'aria-label',
      'common:actions.copy'
    )
    expect(screen.getAllByText('wgo_public_client')).toHaveLength(2)
    expect(screen.getByText('oauth_clients.public_credential_note')).toBeInTheDocument()
    expect(screen.queryByTestId('oauth-client-copy-client-secret')).not.toBeInTheDocument()
  })

  it('keeps the admin view limited to governance actions', async () => {
    mockedOAuthClientAdminApis.getOAuthClients.mockResolvedValue({
      total: 1,
      items: [client],
    })

    render(<OAuthClientManagement mode="admin" />)

    expect(await screen.findByTestId('oauth-client-card-8')).toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-owner-8')).toHaveTextContent('developer')
    expect(screen.queryByTestId('oauth-client-create-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('oauth-client-edit-8')).not.toBeInTheDocument()
    expect(screen.queryByTestId('oauth-client-rotate-8')).not.toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-toggle-8')).toBeInTheDocument()
    expect(screen.getByTestId('oauth-client-delete-8')).toBeInTheDocument()
  })
})
