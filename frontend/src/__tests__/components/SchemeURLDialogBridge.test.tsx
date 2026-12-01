// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen } from '@testing-library/react'
import { ToastProvider } from '@/components/ui/toast'
import { userApis } from '@/apis/user'
import SchemeURLDialogBridge from '@/components/SchemeURLDialogBridge'

const mockToast = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }))
jest.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/apis/user', () => ({
  userApis: {
    getMcpAuthorizationTarget: jest.fn(),
    getConnectorAuthorizationTarget: jest.fn(),
  },
}))
jest.mock('@/features/settings/components/ConnectorOAuthDialog', () => ({
  __esModule: true,
  default: ({ open, slug }: { open: boolean; slug: string }) =>
    open ? <div>connector:{slug}</div> : null,
}))
jest.mock('@/features/settings/components/McpProviderConfigDialog', () => ({
  McpProviderConfigDialog: ({ open, serviceId }: { open: boolean; serviceId: string }) =>
    open ? <div>personal:{serviceId}</div> : null,
}))

const resolveTarget = jest.mocked(userApis.getMcpAuthorizationTarget)
const resolveConnector = jest.mocked(userApis.getConnectorAuthorizationTarget)

async function openLegacyLink(service: string) {
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('wegent:open-dialog', {
        detail: { type: 'mcp-provider-config', params: { provider: 'dingtalk', service } },
      })
    )
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockToast.mockImplementation(() => ({ dismiss: jest.fn() }))
})

test.each([
  ['ai_table', 'dingtalk_aitable'],
  ['table', 'dingtalk_sheet'],
])('opens the connector from a historical %s link', async (service, slug) => {
  resolveTarget.mockResolvedValueOnce({ type: 'connector', slug })
  render(<SchemeURLDialogBridge />)
  await openLegacyLink(service)
  expect(resolveTarget).toHaveBeenCalledWith('dingtalk', service)
  expect(screen.getByText(`connector:${slug}`)).toBeInTheDocument()
  expect(screen.queryByText(/^personal:/)).not.toBeInTheDocument()
})

test('opens personal configuration when the server explicitly selects it', async () => {
  resolveTarget.mockResolvedValueOnce({ type: 'personal' })
  render(<SchemeURLDialogBridge />)
  await openLegacyLink('ai_table')
  expect(screen.getByText('personal:ai_table')).toBeInTheDocument()
})

test('opens the published connector from a link using the built-in slug', async () => {
  resolveConnector.mockResolvedValueOnce({ type: 'connector', slug: 'published-ai-table' })
  render(<SchemeURLDialogBridge />)
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('wegent:open-dialog', {
        detail: { type: 'connector-oauth', params: { slug: 'dingtalk_aitable' } },
      })
    )
  })
  expect(resolveConnector).toHaveBeenCalledWith('dingtalk_aitable')
  expect(screen.getByText('connector:published-ai-table')).toBeInTheDocument()
})

test('ignores an authorization lookup completed after changing tasks', async () => {
  let finish: (target: Awaited<ReturnType<typeof resolveTarget>>) => void = () => {}
  resolveTarget.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  render(<SchemeURLDialogBridge />)
  const original = window.location.href
  window.history.replaceState(null, '', '/chat?taskId=1')
  try {
    await openLegacyLink('ai_table')
    expect(mockToast).toHaveBeenCalledWith({ title: 'common:loading', duration: Infinity })
    window.history.replaceState(null, '', '/chat?taskId=2')
    await act(async () => finish({ type: 'personal' }))
    expect(screen.queryByText(/^personal:/)).not.toBeInTheDocument()
    expect(mockToast.mock.results[0].value.dismiss).toHaveBeenCalled()
  } finally {
    window.history.replaceState(null, '', original)
  }
})

test.each(['unavailable', 'request failed'])(
  'does not open personal configuration on %s',
  async state => {
    if (state === 'unavailable') {
      resolveTarget.mockResolvedValueOnce({ type: 'unavailable' })
    } else {
      resolveTarget.mockRejectedValueOnce(new Error('request failed'))
    }
    render(<SchemeURLDialogBridge />)
    await openLegacyLink('table')
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
    expect(screen.queryByText(/^personal:/)).not.toBeInTheDocument()
  }
)

test('retries the same authorization lookup after a recoverable failure', async () => {
  resolveTarget
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce({ type: 'connector', slug: 'dingtalk_sheet' })
  render(<SchemeURLDialogBridge />)
  await openLegacyLink('table')
  const { action } = mockToast.mock.calls.at(-1)![0]
  render(<ToastProvider>{action}</ToastProvider>)
  await act(async () => fireEvent.click(screen.getByTestId('retry-mcp-authorization-lookup')))
  expect(resolveTarget.mock.calls).toEqual([
    ['dingtalk', 'table'],
    ['dingtalk', 'table'],
  ])
  expect(screen.getByText('connector:dingtalk_sheet')).toBeInTheDocument()
})
