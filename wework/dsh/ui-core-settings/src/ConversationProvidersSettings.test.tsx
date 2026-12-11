import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { openExternalUrl } from '@/lib/external-links'
import { ConversationProvidersSettings } from './ConversationProvidersSettings'

vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
vi.mock('@/lib/external-links', () => ({ openExternalUrl: vi.fn() }))
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

test('offers OpenCode connection without a command form and explains a missing installation', async () => {
  const executor = vi.mocked(requestLocalExecutor).mockReset()
  executor.mockImplementation(async method => {
    if (method === 'runtime.runner.acp_provider.list') {
      return {
        provider_instances: [
          {
            id: 'acp-opencode',
            kind: 'opencode',
            label: 'OpenCode',
            available: false,
            error: 'not_configured',
          },
        ],
      }
    }
    return { available: false, error: 'executable_not_found' }
  })
  const user = userEvent.setup()
  render(<ConversationProvidersSettings />)
  await user.click(await screen.findByTestId('conversation-provider-connect-opencode'))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'workbench.opencode_provider_not_installed'
  )
  expect(screen.queryByTestId('conversation-provider-form')).not.toBeInTheDocument()
  expect(executor).toHaveBeenCalledWith('runtime.runner.acp_provider.save', { kind: 'opencode' })
})

test('keeps the provider draft and skips catalog notification when discovery fails', async () => {
  const executor = vi.mocked(requestLocalExecutor)
  executor.mockImplementation(async method => {
    if (method === 'runtime.runner.acp_provider.list') return { provider_instances: [] }
    throw new Error(method)
  })
  const listener = vi.fn()
  window.addEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, listener)
  const user = userEvent.setup()
  try {
    render(<ConversationProvidersSettings />)
    await user.click(await screen.findByTestId('conversation-provider-add-acp'))
    await user.type(screen.getByTestId('conversation-provider-name'), 'Unreachable agent')
    await user.type(screen.getByTestId('conversation-provider-executable'), '/path/to/agent')
    await user.type(screen.getByTestId('conversation-provider-arguments'), 'acp')
    executor.mockResolvedValueOnce({ available: false, error: 'connection_failed' })

    await user.click(screen.getByTestId('conversation-provider-save'))

    expect(screen.getByRole('alert')).toHaveTextContent(
      'workbench.conversation_provider_probe_failed'
    )
    expect(screen.getByTestId('conversation-provider-executable')).toHaveValue('/path/to/agent')
    expect(screen.getByTestId('conversation-provider-arguments')).toHaveValue('acp')
    expect(screen.getByTestId('conversation-provider-save')).toBeEnabled()
    executor.mockResolvedValueOnce({ available: false, error: 'executable_not_found' })

    await user.click(screen.getByTestId('conversation-provider-save'))

    const executable = screen.getByTestId('conversation-provider-executable')
    expect(executable).toHaveAttribute('aria-invalid', 'true')
    expect(executable).toHaveAccessibleDescription(
      'workbench.conversation_provider_executable_not_found'
    )
    await user.type(executable, '-corrected')
    expect(executable).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(listener).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, listener)
  }
})

test('signs in from the Antigravity settings and refreshes only when verified', async () => {
  const executor = vi.mocked(requestLocalExecutor)
  const initial = {
    id: 'antigravity',
    kind: 'antigravity',
    label: 'Antigravity',
    executable: 'agy',
  }
  const authUrl =
    'https://accounts.google.com/o/oauth2/auth?state=fixture&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
  const changed = vi.fn()
  let authenticated = false
  executor.mockImplementation(async method => {
    if (method === 'runtime.runner.acp_provider.list')
      return { provider_instances: [{ ...initial, available: authenticated }] }
    if (method === 'runtime.runner.acp_provider.auth.start')
      return { flowId: 'fixture', status: 'awaiting_code', authorizationUrl: authUrl }
    if (method === 'runtime.runner.acp_provider.auth.complete') {
      authenticated = true
      return { flowId: 'fixture', status: 'signed_in' }
    }
    throw new Error(method)
  })
  vi.mocked(openExternalUrl).mockResolvedValue(true)
  window.addEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, changed)
  const user = userEvent.setup()
  try {
    render(<ConversationProvidersSettings />)
    await user.click(await screen.findByTestId('antigravity-login'))
    const code = await screen.findByTestId('antigravity-login-code')
    expect(code).toHaveAttribute('type', 'password')
    expect(changed).not.toHaveBeenCalled()
    await user.type(code, 'sample-code')
    await user.click(screen.getByTestId('antigravity-login-submit'))
    expect(executor).toHaveBeenCalledWith('runtime.runner.acp_provider.auth.complete', {
      flowId: 'fixture',
      code: 'sample-code',
    })
    expect(await screen.findByText('workbench.antigravity_provider_connected')).toBeVisible()
    expect(screen.queryByTestId('antigravity-login-code')).not.toBeInTheDocument()
    expect(changed).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, changed)
  }
})

test('refreshes the signed-in Antigravity model directory without signing in again', async () => {
  const executor = vi.mocked(requestLocalExecutor).mockReset()
  const instance = {
    id: 'antigravity',
    kind: 'antigravity',
    label: 'Antigravity',
    executable: 'agy',
    args: ['acp'],
    available: true,
  }
  executor.mockImplementation(async method => {
    if (method === 'runtime.runner.acp_provider.list') {
      return { provider_instances: [instance] }
    }
    throw new Error(method)
  })
  const changed = vi.fn()
  window.addEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, changed)
  try {
    render(<ConversationProvidersSettings />)
    const refresh = await screen.findByTestId('conversation-provider-refresh-antigravity')
    const user = userEvent.setup()
    executor.mockResolvedValueOnce({ available: false })
    await user.click(refresh)

    expect(screen.getByRole('alert')).toHaveTextContent(
      'workbench.conversation_provider_refresh_failed'
    )
    expect(changed).not.toHaveBeenCalled()
    executor.mockResolvedValueOnce(instance)
    await user.click(refresh)

    expect(changed).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(executor).toHaveBeenCalledWith('runtime.runner.acp_provider.save', {
      id: 'antigravity',
      kind: 'antigravity',
      label: 'Antigravity',
      executable: 'agy',
      args: ['acp'],
    })
    expect(executor.mock.calls.map(([method]) => method)).not.toContain(
      'runtime.runner.acp_provider.auth.start'
    )
  } finally {
    window.removeEventListener(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, changed)
  }
})

test.each([false, true])(
  'makes sign-in the primary action for an Antigravity tool without a connection (connected=%s)',
  async connected => {
    const executor = vi.mocked(requestLocalExecutor)
    executor.mockImplementation(async method => {
      if (method === 'runtime.runner.acp_provider.list')
        return {
          provider_instances: [
            {
              id: 'antigravity',
              kind: 'antigravity',
              label: 'Antigravity',
              executable: 'agy',
              available: connected,
              ...(!connected ? { error: 'not_configured' } : {}),
            },
          ],
        }
      if (method === 'runtime.runner.acp_provider.auth.start')
        return { flowId: 'fixture', status: 'starting' }
      if (method === 'runtime.runner.acp_provider.auth.cancel')
        return { flowId: 'fixture', status: 'cancelled' }
      throw new Error(method)
    })
    const user = userEvent.setup()
    render(<ConversationProvidersSettings />)
    await user.click(
      await screen.findByTestId(
        connected
          ? 'conversation-provider-edit-antigravity'
          : 'conversation-provider-setup-antigravity'
      )
    )
    const login = screen.getByTestId('antigravity-login-in-form')
    if (connected) {
      expect(login).toHaveAttribute('type', 'button')
      expect(screen.getByTestId('conversation-provider-save')).toHaveAttribute('type', 'submit')
    } else {
      expect(login).toHaveAttribute('type', 'submit')
      expect(screen.queryByTestId('conversation-provider-save')).not.toBeInTheDocument()
      await user.click(login)
      expect(executor).toHaveBeenLastCalledWith('runtime.runner.acp_provider.auth.start', {
        executable: 'agy',
      })
      await user.click(screen.getByTestId('antigravity-login-cancel'))
    }
  }
)

test.each([
  {
    redirect: 'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini',
    opens: true,
  },
  { redirect: 'https://example.com', opens: false },
])('checks the connected Antigravity account and validates its browser redirect', async input => {
  const executor = vi.mocked(requestLocalExecutor).mockReset()
  const open = vi.mocked(openExternalUrl).mockReset().mockResolvedValue(true)
  const verificationUrl =
    'https://accounts.google.com/v3/signin/continue?continue=' + encodeURIComponent(input.redirect)
  executor.mockImplementation(async method => {
    if (method === 'runtime.runner.acp_provider.list') {
      return {
        provider_instances: [
          { id: 'antigravity', kind: 'antigravity', label: 'Antigravity', available: true },
        ],
      }
    }
    if (method === 'runtime.runner.acp_provider.auth.verify_account') {
      return { status: 'verification_required', verificationUrl }
    }
    throw new Error(method)
  })
  const user = userEvent.setup()
  render(<ConversationProvidersSettings />)
  await user.click(await screen.findByTestId('antigravity-verify-account'))
  if (input.opens) {
    expect(await screen.findByRole('status')).toHaveTextContent(
      'workbench.antigravity_verification_opened'
    )
    expect(open).toHaveBeenCalledWith(verificationUrl, { target: 'system' })
  } else {
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'workbench.antigravity_verification_failed'
    )
    expect(open).not.toHaveBeenCalled()
  }
  expect(executor.mock.calls.map(([method]) => method)).toEqual([
    'runtime.runner.acp_provider.list',
    'runtime.runner.acp_provider.auth.verify_account',
  ])
})

test.each(['antigravity-verify-account', 'conversation-provider-refresh-antigravity'])(
  '%s reveals the existing sign-in control for a signed-out Antigravity account',
  async control => {
    const executor = vi.mocked(requestLocalExecutor).mockReset()
    const open = vi.mocked(openExternalUrl).mockReset()
    let available = true
    executor.mockImplementation(async method => {
      if (method === 'runtime.runner.acp_provider.list') {
        return {
          provider_instances: [
            { id: 'antigravity', kind: 'antigravity', label: 'Antigravity', available },
          ],
        }
      }
      if (method === 'runtime.runner.acp_provider.save') {
        available = false
        return { available, error: 'authentication_required' }
      }
      if (method === 'runtime.runner.acp_provider.auth.verify_account') {
        available = false
        return { status: 'sign_in_required' }
      }
      throw new Error(method)
    })
    const user = userEvent.setup()
    render(<ConversationProvidersSettings />)
    await user.click(await screen.findByTestId(control))
    expect(await screen.findByTestId('antigravity-login')).toBeEnabled()
    expect(screen.queryByTestId('antigravity-verify-account')).not.toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
  }
)
