import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import {
  newStandInPrimaryRole,
  STAND_IN_DINGTALK_PROVIDER,
  type StandInRole,
} from '@/api/personalStandIn'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import type { TemporaryConnectionApprovalApi } from '@/api/backend/temporaryConnectionApproval'
import { TemporaryConnectionApprovals } from '@/components/plugins/TemporaryConnectionApprovals'
import { DeviceConnections } from '../device-management/DeviceConnections'
import { StandInConnectionCatalog } from './StandInConnectionCatalog'
import { StandInConnectionSettings } from './StandInConnectionSettings'
import { StandInSourceConnections } from './StandInSourceConnections'
import { EMAIL_PROVIDER } from './standInEmailConnectionsModel'
import { GIT_CONNECTION_PREFIX } from './standInGitConnectionsModel'

function createMetadataMailProvider(
  overrides: Partial<ConnectionProviderDescriptor> = {}
): ConnectionProviderDescriptor {
  return {
    id: '@example/connection-mail/mailbox',
    displayName: 'Example Mail',
    channel: 'email',
    activationMode: 'ordered',
    resourceSelection: 'list',
    actions: [{ id: 'send_email', resourceKinds: ['inbox'] }],
    resourceKinds: ['inbox'],
    resourceLabels: { inbox: 'Inbox' },
    dependencies: [],
    availability: { status: 'ready', accountName: 'Workspace Mail' },
    ...overrides,
  }
}

test('device checks are on demand and never substitute account or previous device authorization', async () => {
  const provider = createMetadataMailProvider({ availability: { status: 'unchecked' } })
  const previous = Promise.withResolvers<{ items: ConnectionProviderDescriptor[] }>()
  const query = vi.fn<StandInExecutorApi['connectionProviders']>(async (deviceId, options) => {
    if (options?.catalogSource !== 'device') return { items: [createMetadataMailProvider()] }
    if (!options.checkAccounts) return { items: [provider] }
    if (deviceId === 'first') return previous.promise
    return { items: [{ ...provider, availability: { status: 'auth_required' } }] }
  })
  const search = vi.fn()
  const api = {
    connectionProviders: query,
    searchConnectionResources: search,
  } as unknown as StandInExecutorApi
  const panel = (deviceId: string) => (
    <DeviceConnections api={api} deviceId={deviceId} localDeviceId="local" deviceName={deviceId} />
  )
  const { rerender } = render(panel('first'))
  const row = 'device-auth-provider-' + provider.id
  await screen.findByTestId(row)
  expect(query).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId(row))
  await waitFor(() =>
    expect(query).toHaveBeenCalledWith('first', {
      catalogSource: 'device',
      providerId: provider.id,
      checkAccounts: true,
    })
  )
  rerender(panel('second'))
  fireEvent.click(await screen.findByTestId(row))
  previous.resolve({ items: [createMetadataMailProvider()] })
  await screen.findByTestId('stand-in-connection-' + provider.id + '-authorization')
  expect(screen.queryByText('Workspace Mail')).not.toBeInTheDocument()
  expect(screen.queryByTestId('stand-in-connection-scope')).not.toBeInTheDocument()
  expect(search).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId(row))
  expect(screen.getByTestId(row)).toHaveTextContent(/需要登录授权|Sign-in required/i)
  rerender(panel('third'))
  expect(await screen.findByTestId(row)).toHaveTextContent(/待检查|Not checked/i)
  expect(
    query.mock.calls.filter(([deviceId, options]) => deviceId === 'second' && !options?.providerId)
  ).toHaveLength(1)
  expect(query.mock.calls.every(([, options]) => options?.catalogSource === 'device')).toBe(true)
})

test.each([
  ['plugin_disabled', /连接插件已停用|Connection plugin is disabled/i],
  ['dependency_disabled', /依赖插件已停用|Required plugin is disabled/i],
  ['unchecked', /连接可用|Connection available/i],
] as const)(
  'a refreshed %s directory replaces the expanded account and ignores late checks',
  async (status, summary) => {
    const provider = createMetadataMailProvider()
    const replacement = createMetadataMailProvider({
      availability: { status: 'ready', accountName: 'New account' },
    })
    const firstCheck = Promise.withResolvers<{ items: ConnectionProviderDescriptor[] }>()
    const refresh = Promise.withResolvers<{ items: ConnectionProviderDescriptor[] }>()
    const recheck = Promise.withResolvers<{ items: ConnectionProviderDescriptor[] }>()
    const query = vi
      .fn<StandInExecutorApi['connectionProviders']>()
      .mockResolvedValueOnce({ items: [{ ...provider, availability: { status: 'unchecked' } }] })
      .mockReturnValueOnce(firstCheck.promise)
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce({ items: [provider] })
      .mockReturnValueOnce(recheck.promise)
      .mockResolvedValueOnce({ items: [replacement] })
    const api = { connectionProviders: query } as unknown as StandInExecutorApi
    render(
      <DeviceConnections api={api} deviceId="cloud" localDeviceId="local" deviceName="Cloud" />
    )
    const row = 'device-auth-provider-' + provider.id
    fireEvent.click(await screen.findByTestId(row))
    fireEvent.click(screen.getByTestId(row))
    fireEvent.click(screen.getByTestId('device-auth-refresh'))
    fireEvent.click(screen.getByTestId(row))
    await screen.findByText('Workspace Mail')
    fireEvent.click(screen.getByTestId('device-auth-recheck'))
    refresh.resolve({
      items: [{ ...provider, displayName: 'Updated mail', availability: { status } }],
    })
    await screen.findByText('Updated mail')
    expect(screen.queryByText('Workspace Mail')).not.toBeInTheDocument()
    const message = status === 'unchecked' ? 'New account' : summary
    expect(await screen.findByText(message)).toBeVisible()
    await act(async () => {
      firstCheck.resolve({ items: [] })
      recheck.resolve({ items: [provider] })
    })
    expect(screen.queryByText('Workspace Mail')).not.toBeInTheDocument()
    expect(screen.getByText(message)).toBeVisible()
    fireEvent.click(screen.getByTestId(row))
    expect(screen.getByTestId(row)).toHaveTextContent(summary)
  }
)

test('metadata-driven email-channel list provider auto-loads multiple accounts, hides search form, binds multiple accounts, and shows email outbound policy', async () => {
  const provider = createMetadataMailProvider()
  const searchConnectionResources = vi
    .fn<StandInExecutorApi['searchConnectionResources']>()
    .mockResolvedValueOnce({
      items: [
        {
          id: 'inbox-primary',
          name: 'alice@example.com',
          kind: 'inbox',
          profile: 'acct-alice',
          accountId: 'acct-alice',
          providerId: provider.id,
        },
        {
          id: 'inbox-support',
          name: 'support@example.com',
          kind: 'inbox',
          profile: 'acct-support',
          accountId: 'acct-support',
          providerId: provider.id,
        },
      ],
      hasMore: true,
      nextCursor: 'page-2',
    })
    .mockResolvedValueOnce({
      items: [
        {
          id: 'inbox-billing',
          name: 'billing@example.com',
          kind: 'inbox',
          profile: 'acct-billing',
          accountId: 'acct-billing',
          providerId: provider.id,
        },
      ],
      hasMore: false,
    })

  const api = {
    searchConnectionResources,
  } as unknown as StandInExecutorApi

  function Harness() {
    const [role, setRole] = useState<StandInRole>(() => ({
      ...newStandInPrimaryRole('local'),
      connections: [],
    }))
    return (
      <StandInSourceConnections
        role={role}
        provider={provider}
        api={api}
        deviceId="local"
        localDeviceId="local"
        disabled={false}
        onChange={setRole}
      />
    )
  }

  render(<Harness />)

  const prefix = `stand-in-connection-${provider.id}`

  // Keyword search form is hidden for list-selection providers.
  expect(screen.queryByTestId(`${prefix}-query`)).not.toBeInTheDocument()
  expect(screen.queryByTestId(`${prefix}-search`)).not.toBeInTheDocument()

  // Auto-loads resources once with empty query on mount.
  await waitFor(() => {
    expect(screen.getByTestId(`${prefix}-result-inbox-primary`)).toBeInTheDocument()
    expect(screen.getByTestId(`${prefix}-result-inbox-support`)).toBeInTheDocument()
  })
  expect(searchConnectionResources).toHaveBeenCalledTimes(1)
  expect(searchConnectionResources).toHaveBeenCalledWith(
    'local',
    provider.id,
    'inbox',
    '',
    undefined
  )

  // Pagination works with empty query for list-selection providers.
  fireEvent.click(screen.getByTestId(`${prefix}-search-more`))
  await waitFor(() => {
    expect(screen.getByTestId(`${prefix}-result-inbox-billing`)).toBeInTheDocument()
  })
  expect(searchConnectionResources).toHaveBeenNthCalledWith(
    2,
    'local',
    provider.id,
    'inbox',
    '',
    'page-2'
  )

  // Bind multiple accounts and verify email outbound reply confirmation policy.
  fireEvent.click(screen.getByTestId(`${prefix}-result-inbox-primary`))
  fireEvent.click(screen.getByTestId(`${prefix}-result-inbox-support`))

  await waitFor(() => {
    expect(screen.getByTestId('stand-in-processing-settings')).toBeInTheDocument()
  })
  fireEvent.click(screen.getByTestId('stand-in-processing-settings-toggle'))

  const primaryConfirmSwitch = screen.getByTestId(`${prefix}-policy-inbox-primary-confirm-replies`)
  const supportConfirmSwitch = screen.getByTestId(`${prefix}-policy-inbox-support-confirm-replies`)
  expect(primaryConfirmSwitch).toBeChecked()
  expect(supportConfirmSwitch).toBeChecked()

  // Unchecking opens the email-specific confirmation dialog (mentions original senders / new recipients).
  fireEvent.click(primaryConfirmSwitch)
  await waitFor(() => {
    expect(
      screen.getByTestId(`${prefix}-policy-inbox-primary-authorization-dialog`)
    ).toHaveTextContent(/new recipients|新收件人/i)
  })
})

test('list provider resets auto-load across authorization loss and recovery while search provider preserves manual search', async () => {
  const listProvider = createMetadataMailProvider({
    availability: { status: 'auth_required' },
  })
  const searchConnectionResources = vi
    .fn<StandInExecutorApi['searchConnectionResources']>()
    .mockResolvedValue({
      items: [
        {
          id: 'inbox-1',
          name: 'ops@example.com',
          kind: 'inbox',
          profile: 'acct-ops',
          accountId: 'acct-ops',
          providerId: listProvider.id,
        },
      ],
      hasMore: false,
    })

  const api = {
    searchConnectionResources,
  } as unknown as StandInExecutorApi

  const role: StandInRole = { ...newStandInPrimaryRole('local'), connections: [] }
  const { rerender } = render(
    <StandInSourceConnections
      role={role}
      provider={listProvider}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )

  // Does not auto-load while auth_required.
  expect(searchConnectionResources).not.toHaveBeenCalled()

  // Transitions to ready -> auto-loads once.
  rerender(
    <StandInSourceConnections
      role={role}
      provider={createMetadataMailProvider({ availability: { status: 'ready' } })}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  await waitFor(() => expect(searchConnectionResources).toHaveBeenCalledTimes(1))

  // Losing authorization and becoming ready again reloads once.
  rerender(
    <StandInSourceConnections
      role={role}
      provider={createMetadataMailProvider({ availability: { status: 'auth_required' } })}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  rerender(
    <StandInSourceConnections
      role={role}
      provider={createMetadataMailProvider({ availability: { status: 'ready' } })}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  await waitFor(() => expect(searchConnectionResources).toHaveBeenCalledTimes(2))

  // Search-based provider (default) does not auto-load and keeps search form visible.
  const searchProvider: ConnectionProviderDescriptor = {
    id: '@example/connection-chat/channel',
    displayName: 'Example Chat',
    channel: 'message',
    resourceSelection: 'search',
    resourceKinds: ['group'],
    dependencies: [],
    availability: { status: 'ready', profile: 'default' },
  }
  const searchApi = {
    searchConnectionResources: vi.fn<StandInExecutorApi['searchConnectionResources']>(),
  } as unknown as StandInExecutorApi
  render(
    <StandInSourceConnections
      role={role}
      provider={searchProvider}
      api={searchApi}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  expect(screen.getByTestId(`stand-in-connection-${searchProvider.id}-query`)).toBeInTheDocument()
  expect(screen.getByTestId(`stand-in-connection-${searchProvider.id}-search`)).toBeInTheDocument()
  expect(searchApi.searchConnectionResources).not.toHaveBeenCalled()
})

test('catalog and settings derive email/git metadata without hardcoded internal provider IDs', async () => {
  const emailProvider = createMetadataMailProvider()
  const gitProvider: ConnectionProviderDescriptor = {
    id: '@example/connection-scm/repo',
    displayName: 'Example Git',
    channel: 'git',
    resourceKinds: ['repository'],
    dependencies: [],
    availability: { status: 'ready' },
  }
  const dingTalkProvider: ConnectionProviderDescriptor = {
    id: STAND_IN_DINGTALK_PROVIDER,
    displayName: 'DingTalk',
    channel: 'message',
    resourceKinds: ['group', 'direct'],
    dependencies: [],
    availability: { status: 'ready' },
  }
  const role: StandInRole = { ...newStandInPrimaryRole('local'), connections: [] }

  const onSelect = vi.fn()
  const { unmount } = render(
    <StandInConnectionCatalog
      role={role}
      projects={[]}
      providers={[emailProvider, gitProvider, dingTalkProvider]}
      loading={false}
      disabled={false}
      scheduling={false}
      onSelect={onSelect}
    />
  )

  const mailCatalogButton = screen.getByTestId(`stand-in-add-${emailProvider.id}-connection`)
  const gitCatalogButton = screen.getByTestId(`stand-in-add-${gitProvider.id}-connection`)
  expect(mailCatalogButton.querySelector('.lucide-mail')).toBeInTheDocument()
  expect(gitCatalogButton.querySelector('.lucide-git-branch')).toBeInTheDocument()
  expect(screen.getByTestId('stand-in-add-dingtalk-connection')).toBeInTheDocument()
  unmount()

  // Selecting the metadata-driven email provider in StandInConnectionSettings uses scopeEditor
  // (suppresses duplicate detail header when onDetailTitleChange is supplied).
  const onDetailTitleChange = vi.fn()
  const api = {
    connectionProviders: vi.fn(async () => ({ items: [emailProvider] })),
    searchConnectionResources: vi.fn(async () => ({ items: [], hasMore: false })),
  } as unknown as StandInExecutorApi

  render(
    <StandInConnectionSettings
      role={role}
      projects={[]}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
      onDetailTitleChange={onDetailTitleChange}
    />
  )

  fireEvent.click(await screen.findByTestId(`stand-in-add-${emailProvider.id}-connection`))

  await waitFor(() => {
    expect(
      screen.getByTestId(`stand-in-connection-${emailProvider.id}-connections`)
    ).toBeInTheDocument()
  })
  expect(onDetailTitleChange).toHaveBeenCalledWith(
    emailProvider.displayName,
    emailProvider.id,
    null
  )
  expect(screen.queryByRole('heading', { name: emailProvider.displayName })).not.toBeInTheDocument()
})

test.each(['claude_code', 'acp'] as const)(
  'built-in email keeps reply confirmation settings for %s',
  async runtime => {
    const provider = createMetadataMailProvider({ id: EMAIL_PROVIDER, displayName: 'Email' })
    const mailbox = {
      id: 'acct-alice',
      email: 'alice@example.com',
      username: 'alice',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true },
    }
    const scope = {
      id: 'inbox',
      providerId: EMAIL_PROVIDER,
      kind: 'inbox',
      profile: mailbox.id,
      name: mailbox.email,
      policy: { automatic: true, askBeforeAct: true },
    }
    const role: StandInRole = {
      ...newStandInPrimaryRole('local'),
      model: { runtime, provider: 'fixture', model_id: 'fixture' },
      connections: [scope],
    }
    const api = {
      connectionProviders: vi.fn(async () => ({ items: [provider] })),
      emailAccounts: vi.fn(async () => ({ items: [mailbox] })),
    } as unknown as StandInExecutorApi
    const onChange = vi.fn()
    render(
      <StandInConnectionSettings
        role={role}
        projects={[]}
        api={api}
        deviceId="local"
        localDeviceId="local"
        disabled={false}
        onChange={onChange}
      />
    )

    fireEvent.click(await screen.findByTestId(`stand-in-add-${EMAIL_PROVIDER}-connection`))
    await screen.findByTestId('stand-in-email-connections')
    await waitFor(() =>
      expect(screen.getByTestId(`stand-in-email-open-scope-${mailbox.id}`)).toBeEnabled()
    )
    fireEvent.click(screen.getByTestId(`stand-in-email-open-scope-${mailbox.id}`))
    fireEvent.click(await screen.findByTestId('stand-in-processing-settings-toggle'))
    const policy = `stand-in-email-policy-${mailbox.id}`
    const toggle = screen.getByTestId(`${policy}-confirm-replies`)
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    const dialog = await screen.findByTestId(`${policy}-authorization-dialog`)
    expect(dialog).toHaveTextContent(mailbox.email)
    expect(dialog).toHaveTextContent('新收件人')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId(`${policy}-keep-confirmation`))
    expect(toggle).toBeChecked()
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    fireEvent.click(await screen.findByTestId(`${policy}-allow-replies`))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...role,
      connections: [{ ...scope, policy: { ...scope.policy, askBeforeAct: false } }],
    })
  }
)

test('TemporaryConnectionApprovals displays declaredCapabilities when non-empty and omits when absent', async () => {
  const api: TemporaryConnectionApprovalApi = {
    list: vi.fn(async () => [
      {
        approvalId: 'approval-with-caps',
        name: '@example/mail-connector',
        version: '0.2.0',
        sha256: 'a'.repeat(64),
        scope: 'task:1',
        declaredCapabilities: {
          dependencies: [{ alias: 'mail-cli', marketplaceId: 'official', pluginId: 'mail-cli' }],
          cliReadTools: [
            {
              providerId: '@example/mail-connector/inbox',
              alias: 'mail-cli',
              operations: ['list'],
            },
            {
              providerId: '@example/mail-connector/alerts',
              alias: 'mail-cli',
              operations: ['list'],
            },
          ],
          cliActionTools: [
            {
              providerId: '@example/mail-connector/inbox',
              alias: 'mail-cli',
              actions: { send_email: ['send'] },
            },
          ],
          actions: [
            {
              providerId: '@example/mail-connector/inbox',
              id: 'send_email',
              resourceKinds: ['inbox'],
            },
          ],
        },
      },
      {
        approvalId: 'approval-without-caps',
        name: '@example/plain-connector',
        version: '0.1.0',
        sha256: 'b'.repeat(64),
        scope: 'task:1',
      },
    ]),
    resolve: vi.fn(async () => ({})),
  }

  render(
    <TemporaryConnectionApprovals
      api={api}
      address={{ deviceId: 'cloud-1', taskId: 'task-1' }}
      waiting={false}
    />
  )

  const capabilities = await screen.findByTestId('temporary-connection-capabilities')
  expect(capabilities).toHaveTextContent('mail-cli (official/mail-cli)')
  expect(capabilities).toHaveTextContent('@example/mail-connector/inbox · mail-cli: list')
  expect(capabilities).toHaveTextContent('@example/mail-connector/alerts · mail-cli: list')
  expect(capabilities).toHaveTextContent(
    '@example/mail-connector/inbox · mail-cli: send_email (send)'
  )
  expect(capabilities).toHaveTextContent('@example/mail-connector/inbox · send_email (inbox)')
  expect(screen.getAllByTestId('temporary-connection-capabilities')).toHaveLength(1)
  expect(screen.getAllByTestId('temporary-connection-confirm')).toHaveLength(2)
})

test('list provider keeps kind selector for multi-kind discovery and offers explicit retry on initial load failure', async () => {
  const provider = createMetadataMailProvider({
    resourceKinds: ['inbox', 'sent'],
    resourceLabels: { inbox: 'Inbox', sent: 'Sent' },
  })
  const searchConnectionResources = vi
    .fn<StandInExecutorApi['searchConnectionResources']>()
    .mockRejectedValueOnce(new Error('Temporary network outage'))
    .mockResolvedValueOnce({
      items: [
        {
          id: 'inbox-1',
          name: 'alice@example.com',
          kind: 'inbox',
          profile: 'acct-alice',
          accountId: 'acct-alice',
          providerId: provider.id,
        },
      ],
      hasMore: false,
    })

  const api = {
    searchConnectionResources,
  } as unknown as StandInExecutorApi

  render(
    <StandInSourceConnections
      role={{ ...newStandInPrimaryRole('local'), connections: [] }}
      provider={provider}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )

  const prefix = `stand-in-connection-${provider.id}`
  expect(screen.queryByTestId(`${prefix}-query`)).not.toBeInTheDocument()
  expect(screen.queryByTestId(`${prefix}-search`)).not.toBeInTheDocument()
  expect(screen.getByTestId(`${prefix}-kind`)).toBeInTheDocument()

  await waitFor(() => {
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByTestId(`${prefix}-retry`)).toBeInTheDocument()
  })
  // Failed initial auto-load must not spin into an automatic retry loop.
  expect(searchConnectionResources).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByTestId(`${prefix}-retry`))
  await waitFor(() => {
    expect(screen.getByTestId(`${prefix}-result-inbox-1`)).toBeInTheDocument()
  })
  expect(searchConnectionResources).toHaveBeenCalledTimes(2)
  expect(searchConnectionResources).toHaveBeenLastCalledWith(
    'local',
    provider.id,
    'inbox',
    '',
    undefined
  )
})

test('TemporaryConnectionApprovals defensively filters non-string resourceKinds without throwing', async () => {
  const api: TemporaryConnectionApprovalApi = {
    list: vi.fn(async () => [
      {
        approvalId: 'approval-malformed-kinds',
        name: '@example/untrusted-connector',
        version: '0.1.0',
        sha256: 'c'.repeat(64),
        scope: 'task:2',
        declaredCapabilities: {
          dependencies: [
            null,
            42,
            { alias: 'cli-dep', marketplaceId: 'm', pluginId: 'p' },
          ] as never,
          cliReadTools: [null, { alias: 'cli-dep', operations: [null, 123, 'read'] }] as never,
          cliActionTools: [
            null,
            { alias: 'cli-dep', actions: { send: [null, { bad: true }, 'exec'] } },
          ] as never,
          actions: [
            null,
            99,
            {
              providerId: '@example/untrusted-connector/inbox',
              id: 'send_email',
              resourceKinds: [null, 123, { nested: true }, '  inbox  ', '', 'drafts'] as never,
            },
          ] as never,
        },
      },
    ]),
    resolve: vi.fn(async () => ({})),
  }

  render(
    <TemporaryConnectionApprovals
      api={api}
      address={{ deviceId: 'cloud-1', taskId: 'task-2' }}
      waiting={false}
    />
  )

  const capabilities = await screen.findByTestId('temporary-connection-capabilities')
  expect(capabilities).toHaveTextContent(
    '@example/untrusted-connector/inbox · send_email (inbox, drafts)'
  )
  expect(capabilities).toHaveTextContent('cli-dep (m/p)')
  expect(capabilities).toHaveTextContent('cli-dep: read')
  expect(capabilities).toHaveTextContent('cli-dep: send (exec)')
  expect(screen.getByTestId('temporary-connection-confirm')).toBeEnabled()
})

test('TemporaryConnectionApprovals waits for optimistic cloud task creation before listing approvals', async () => {
  let taskExistsOnExecutor = false
  let pendingApproval = false
  const list = vi.fn(async () => {
    if (!taskExistsOnExecutor) {
      throw Object.assign(new Error('Conversation unavailable'), {
        code: 'connection_approval_unavailable',
      })
    }
    return pendingApproval
      ? [
          {
            approvalId: 'approval-after-create',
            name: '@example/cloud-connector',
            version: '0.1.0',
            sha256: 'd'.repeat(64),
            scope: 'task:task-new',
          },
        ]
      : []
  })
  const api: TemporaryConnectionApprovalApi = {
    list,
    resolve: vi.fn(async () => ({})),
  }
  const address = { deviceId: 'cloud-1', taskId: 'task-new' }

  const view = render(
    <TemporaryConnectionApprovals
      api={api}
      address={address}
      creating
      task={{ optimistic: true, status: 'creating' }}
      waiting
    />
  )

  expect(list).not.toHaveBeenCalled()
  expect(screen.queryByTestId('temporary-connection-list-retry')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()

  // A failed optimistic launch never created an executor task and must stay silent.
  view.rerender(
    <TemporaryConnectionApprovals
      api={api}
      address={address}
      creating={false}
      task={{ optimistic: true, status: 'failed' }}
      waiting={false}
    />
  )
  expect(list).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()

  // Archived tasks are rejected by the executor and must not trigger list calls.
  view.rerender(
    <TemporaryConnectionApprovals
      api={api}
      address={address}
      creating={false}
      task={{ status: 'archived' }}
      waiting={false}
    />
  )
  expect(list).not.toHaveBeenCalled()

  // Once creation is accepted by the executor, the initial list runs and succeeds cleanly.
  taskExistsOnExecutor = true
  view.rerender(
    <TemporaryConnectionApprovals
      api={api}
      address={address}
      creating={false}
      task={{ optimistic: true, status: 'running' }}
      waiting
    />
  )
  await waitFor(() => {
    expect(list).toHaveBeenCalledTimes(1)
  })
  expect(list).toHaveBeenCalledWith('cloud-1', 'task-new')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()

  // When the turn settles with a pending connector, refresh displays the confirmation control.
  pendingApproval = true
  view.rerender(
    <TemporaryConnectionApprovals
      api={api}
      address={address}
      creating={false}
      task={{ optimistic: false, status: 'failed' }}
      waiting={false}
      latestMessage={{ id: 'assistant-1', role: 'assistant', status: 'done' }}
    />
  )
  expect(await screen.findByTestId('temporary-connection-confirm')).toBeEnabled()
  expect(list).toHaveBeenCalledTimes(2)
})

test('outbound confirmation policy follows provider.actions and uses channel for dialog copy', async () => {
  const dynamicActionProvider: ConnectionProviderDescriptor = {
    id: '@example/connection-chat/room',
    displayName: 'Example Chat',
    channel: 'message',
    resourceSelection: 'list',
    actions: [{ id: 'post_reply', resourceKinds: ['room'] }],
    resourceKinds: ['room'],
    resourceLabels: { room: 'Room' },
    dependencies: [],
    availability: { status: 'ready', accountName: 'Workspace Chat' },
  }
  const emailWithoutActions: ConnectionProviderDescriptor = createMetadataMailProvider({
    id: '@example/connection-mail-readonly/mailbox',
    displayName: 'Readonly Mail',
    actions: [],
  })
  const dingTalkProvider: ConnectionProviderDescriptor = {
    id: STAND_IN_DINGTALK_PROVIDER,
    displayName: 'DingTalk',
    channel: 'message',
    resourceSelection: 'search',
    resourceKinds: ['group', 'direct'],
    dependencies: [],
    availability: { status: 'ready', profile: 'acct-dt', accountName: 'DingTalk User' },
  }

  const api = {
    searchConnectionResources: vi.fn(async () => ({ items: [], hasMore: false })),
  } as unknown as StandInExecutorApi

  // 1. Non-email provider with declared actions shows outbound confirmation switch with general copy.
  const chatRole: StandInRole = {
    ...newStandInPrimaryRole('local'),
    connections: [
      {
        id: 'room-1',
        name: 'Release Room',
        kind: 'room',
        profile: 'acct-chat',
        providerId: dynamicActionProvider.id,
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
    ],
  }
  const { unmount: unmountChat } = render(
    <StandInSourceConnections
      role={chatRole}
      provider={dynamicActionProvider}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  fireEvent.click(screen.getByTestId('stand-in-processing-settings-toggle'))
  const chatSwitch = screen.getByTestId(
    `stand-in-connection-${dynamicActionProvider.id}-policy-room-1-confirm-replies`
  )
  expect(chatSwitch).toBeChecked()
  fireEvent.click(chatSwitch)
  const chatDialog = await screen.findByTestId(
    `stand-in-connection-${dynamicActionProvider.id}-policy-room-1-authorization-dialog`
  )
  expect(chatDialog).not.toHaveTextContent(/new recipients|新收件人/i)
  unmountChat()

  // 2. Email-channel provider without actions does NOT show an invalid outbound switch.
  const readonlyMailRole: StandInRole = {
    ...newStandInPrimaryRole('local'),
    connections: [
      {
        id: 'inbox-ro',
        name: 'alerts@example.com',
        kind: 'inbox',
        profile: 'acct-ro',
        providerId: emailWithoutActions.id,
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
    ],
  }
  const { unmount: unmountReadonlyMail } = render(
    <StandInSourceConnections
      role={readonlyMailRole}
      provider={emailWithoutActions}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  fireEvent.click(screen.getByTestId('stand-in-processing-settings-toggle'))
  expect(
    screen.getByTestId(`stand-in-connection-${emailWithoutActions.id}-policy-inbox-ro`)
  ).toBeInTheDocument()
  expect(
    screen.queryByTestId(
      `stand-in-connection-${emailWithoutActions.id}-policy-inbox-ro-confirm-replies`
    )
  ).not.toBeInTheDocument()
  unmountReadonlyMail()

  // 3. DingTalk without manifest actions preserves outbound confirmation policy UI.
  const dingTalkRole: StandInRole = {
    ...newStandInPrimaryRole('local'),
    connections: [
      {
        id: 'chat-1',
        name: 'Team Chat',
        kind: 'group',
        profile: 'acct-dt',
        providerId: STAND_IN_DINGTALK_PROVIDER,
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
    ],
  }
  render(
    <StandInSourceConnections
      role={dingTalkRole}
      provider={dingTalkProvider}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-scope-group-chat-1'))
  expect(screen.getByTestId('stand-in-dingtalk-policy-chat-1-confirm-replies')).toBeChecked()
})

test('Load More failure preserves failed cursor when clicking Retry instead of restarting from page 1', async () => {
  const provider = createMetadataMailProvider()
  const searchConnectionResources = vi
    .fn<StandInExecutorApi['searchConnectionResources']>()
    .mockResolvedValueOnce({
      items: [
        {
          id: 'inbox-page-1',
          name: 'page1@example.com',
          kind: 'inbox',
          profile: 'acct-1',
          accountId: 'acct-1',
          providerId: provider.id,
        },
      ],
      hasMore: true,
      nextCursor: 'cursor-page-2',
    })
    .mockRejectedValueOnce(new Error('Page 2 failed'))
    .mockResolvedValueOnce({
      items: [
        {
          id: 'inbox-page-2',
          name: 'page2@example.com',
          kind: 'inbox',
          profile: 'acct-2',
          accountId: 'acct-2',
          providerId: provider.id,
        },
      ],
      hasMore: false,
    })

  const api = {
    searchConnectionResources,
  } as unknown as StandInExecutorApi

  render(
    <StandInSourceConnections
      role={{ ...newStandInPrimaryRole('local'), connections: [] }}
      provider={provider}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )

  const prefix = `stand-in-connection-${provider.id}`
  await waitFor(() => {
    expect(screen.getByTestId(`${prefix}-result-inbox-page-1`)).toBeInTheDocument()
  })

  // Trigger Load More which fails on cursor-page-2.
  fireEvent.click(screen.getByTestId(`${prefix}-search-more`))
  await waitFor(() => {
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByTestId(`${prefix}-retry`)).toBeInTheDocument()
  })
  expect(searchConnectionResources).toHaveBeenNthCalledWith(
    2,
    'local',
    provider.id,
    'inbox',
    '',
    'cursor-page-2'
  )

  // Clicking Retry must retry from cursor-page-2 and append page-2 items to page-1 items.
  fireEvent.click(screen.getByTestId(`${prefix}-retry`))
  await waitFor(() => {
    expect(screen.getByTestId(`${prefix}-result-inbox-page-2`)).toBeInTheDocument()
  })
  expect(screen.getByTestId(`${prefix}-result-inbox-page-1`)).toBeInTheDocument()
  expect(searchConnectionResources).toHaveBeenCalledTimes(3)
  expect(searchConnectionResources).toHaveBeenNthCalledWith(
    3,
    'local',
    provider.id,
    'inbox',
    '',
    'cursor-page-2'
  )
})

test('connection detail suppresses unavailable fallback while checking accounts or rendering git connections, and uses scope row styling when truly unavailable', async () => {
  const dingTalkUnchecked: ConnectionProviderDescriptor = {
    id: STAND_IN_DINGTALK_PROVIDER,
    displayName: 'DingTalk',
    channel: 'message',
    resourceSelection: 'search',
    resourceKinds: ['group', 'direct'],
    dependencies: [{ alias: 'dingtalk', status: 'installed' }],
    availability: { status: 'unchecked' },
  }
  const dingTalkReady: ConnectionProviderDescriptor = {
    ...dingTalkUnchecked,
    availability: { status: 'ready', profile: 'acct-dt', accountName: 'Alex' },
  }
  const gitProvider: ConnectionProviderDescriptor = {
    id: `${GIT_CONNECTION_PREFIX}github`,
    displayName: 'GitHub',
    channel: 'git',
    resourceKinds: ['repository'],
    dependencies: [],
    availability: { status: 'unchecked' },
  }
  const disabledProvider: ConnectionProviderDescriptor = {
    id: '@example/connection-chat/channel',
    displayName: 'Example Chat',
    channel: 'message',
    resourceKinds: ['group'],
    dependencies: [],
    availability: { status: 'plugin_disabled' },
  }
  const accountCheck = Promise.withResolvers<{ items: ConnectionProviderDescriptor[] }>()
  const api = {
    connectionProviders: vi.fn<StandInExecutorApi['connectionProviders']>(
      async (_deviceId, options) => {
        if (options?.catalogSource === 'account') return { items: [] }
        if (options?.providerId === STAND_IN_DINGTALK_PROVIDER) {
          return options.checkAccounts ? accountCheck.promise : { items: [dingTalkUnchecked] }
        }
        if (options?.providerId === gitProvider.id) return { items: [gitProvider] }
        if (options?.providerId === disabledProvider.id) return { items: [disabledProvider] }
        return { items: [dingTalkUnchecked, gitProvider, disabledProvider] }
      }
    ),
    searchConnectionResources: vi.fn(async () => ({ items: [], hasMore: false })),
  } as unknown as StandInExecutorApi

  const initialRole: StandInRole = {
    ...newStandInPrimaryRole('local'),
    connections: [
      {
        id: 'chat-1',
        name: 'Release Alerts',
        kind: 'group',
        profile: 'acct-dt',
        providerId: STAND_IN_DINGTALK_PROVIDER,
        collectionKey: 'all-messages',
        configurationSummary: 'All messages',
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
      {
        id: 'repo-1',
        name: 'example/repo',
        kind: 'repository',
        profile: 'github.com:alex',
        providerId: gitProvider.id,
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
      {
        id: 'room-1',
        name: 'Ops Room',
        kind: 'group',
        profile: 'acct-chat',
        providerId: disabledProvider.id,
        configurationSummary: 'Mentions only',
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
    ],
  }

  const onChange = vi.fn()
  const { unmount } = render(
    <StandInConnectionSettings
      role={initialRole}
      projects={[]}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={onChange}
    />
  )

  // 1. Opening DingTalk while account check is still in flight must not flash unavailable fallback.
  fireEvent.click(await screen.findByTestId('stand-in-add-dingtalk-connection'))
  await screen.findByTestId('stand-in-connection-account-checking')
  expect(
    screen.queryByTestId(`stand-in-disconnect-${STAND_IN_DINGTALK_PROVIDER}-chat-1`)
  ).not.toBeInTheDocument()

  accountCheck.resolve({ items: [dingTalkReady] })
  await screen.findByTestId('stand-in-dingtalk-open-scope-group-chat-1')
  expect(
    screen.queryByTestId(`stand-in-disconnect-${STAND_IN_DINGTALK_PROVIDER}-chat-1`)
  ).not.toBeInTheDocument()
  unmount()

  // 2. Opening an unchecked git provider renders StandInGitConnections without duplicate fallback.
  const { unmount: unmountGit } = render(
    <StandInConnectionSettings
      role={initialRole}
      projects={[]}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={onChange}
    />
  )
  fireEvent.click(await screen.findByTestId(`stand-in-add-${gitProvider.id}-connection`))
  await screen.findByTestId('stand-in-git-github')
  expect(
    screen.queryByTestId(`stand-in-disconnect-${gitProvider.id}-repo-1`)
  ).not.toBeInTheDocument()
  unmountGit()

  // 3. Genuinely unavailable provider renders unified scope-row remove control and updates role.
  render(
    <StandInConnectionSettings
      role={initialRole}
      projects={[]}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={onChange}
    />
  )
  fireEvent.click(await screen.findByTestId(`stand-in-add-${disabledProvider.id}-connection`))
  const removeButton = await screen.findByTestId(
    `stand-in-disconnect-${disabledProvider.id}-room-1`
  )
  expect(removeButton).not.toHaveClass('underline')
  expect(removeButton).toHaveAttribute('aria-label', expect.stringContaining('Ops Room'))
  fireEvent.click(removeButton)
  expect(onChange).toHaveBeenCalledExactlyOnceWith({
    ...initialRole,
    connections: initialRole.connections?.filter(row => row.id !== 'room-1'),
  })
})
