import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { newStandInPrimaryRole, type PersonalStandInSettings } from '@/api/personalStandIn'
import {
  isStandInBindingOwner,
  type StandInExecutorApi,
  type StandInInboxWork,
} from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import {
  StandInConnectionSettings,
  type StandInConnectionNavigationHandle,
} from './StandInConnectionSettings'
import { createGitConnectionsModel } from './standInGitConnectionsModel'
import { createEmailConnectionsModel, EMAIL_PROVIDER } from './standInEmailConnectionsModel'
import {
  createConnectionSettingsModel,
  hasConnectionDraft,
  rebaseConnectionDraft,
} from './standInConnectionSettingsModel'
import { useStandInInbox } from './useStandInInbox'
import { useStandInInstance } from './useStandInInstance'
import { effectiveProjectSource, updateProjectSource, type ProjectSource } from './standInProjects'
import { parseStandInEntry } from './standInEntry'
import { newStandInRole } from '@/api/personalStandIn'
import { devices, account } from './standInConnectionFixtures'

it('shows the selected connection when the connection directory fails', async () => {
  const provider = {
    id: 'test-provider',
    displayName: 'Test provider',
    availability: { status: 'ready' },
    dependencies: [],
  }
  const connectionProviders = vi.fn(async (_deviceId: string, options: { providerId?: string }) => {
    if (options.providerId !== provider.id) throw new Error('Directory unavailable')
    return { items: [provider] }
  })
  const input = {
    api: { connectionProviders } as unknown as StandInExecutorApi,
    deviceId: 'mac',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    await waitFor(() => expect(model.getSnapshot().error).toBeTruthy())
    model.setView(provider.id)
    await waitFor(() => expect(model.getSnapshot().provider).toEqual(provider))
    expect(model.getSnapshot()).toMatchObject({ title: provider.displayName, error: null })
  } finally {
    unsubscribe()
  }
})

it('keeps device discovery and installed state available while independent requests are pending', async () => {
  const provider = {
    id: 'device-provider',
    displayName: 'Device provider',
    availability: { status: 'unchecked' },
    dependencies: [{ status: 'ready' }],
  }
  const accountDirectory = Promise.withResolvers<{ items: unknown[] }>()
  const accountCheck = Promise.withResolvers<{ items: unknown[] }>()
  const input = {
    api: {
      connectionProviders: async (
        _deviceId: string,
        options: { catalogSource: string; checkAccounts: boolean }
      ) => {
        if (options.catalogSource === 'account') return accountDirectory.promise
        if (options.checkAccounts) return accountCheck.promise
        return { items: [provider] }
      },
    } as unknown as StandInExecutorApi,
    deviceId: 'mac',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    await waitFor(() => expect(model.getSnapshot().providers).toEqual([provider]))
    expect(model.getSnapshot().loading).toBe(true)
    model.setView(provider.id)
    await waitFor(() =>
      expect(model.getSnapshot()).toMatchObject({
        installed: true,
        accountLoading: true,
        loading: false,
      })
    )
    const authorized = { ...provider, availability: { status: 'ready' } }
    accountCheck.resolve({ items: [authorized] })
    await waitFor(() =>
      expect(model.getSnapshot()).toMatchObject({ accountLoading: false, provider: authorized })
    )
  } finally {
    accountDirectory.resolve({ items: [] })
    accountCheck.resolve({ items: [] })
    unsubscribe()
  }
})

it('resolves the selected provider again when the execution device changes', async () => {
  const provider = {
    id: 'shared-provider',
    displayName: 'Shared provider',
    availability: { status: 'unchecked' },
    dependencies: [],
  }
  const connectionProviders = async (
    deviceId: string,
    { catalogSource }: { catalogSource: string }
  ) => {
    if (deviceId === 'offline-account' && catalogSource === 'account') {
      throw new Error('Account catalog offline')
    }
    const source = deviceId === 'first' ? 'account' : 'device'
    return { items: deviceId !== 'offline-account' && catalogSource === source ? [provider] : [] }
  }
  const input = {
    api: { connectionProviders } as unknown as StandInExecutorApi,
    deviceId: 'first',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  try {
    await waitFor(() => expect(model.getSnapshot().providers).toEqual([provider]))
    model.setView(provider.id)
    const stopSecond = model.subscribe(() => {}, { ...input, deviceId: 'second' })
    try {
      await waitFor(() =>
        expect(model.getSnapshot()).toMatchObject({ provider, detailResolved: true })
      )
    } finally {
      stopSecond()
    }
    const stopOffline = model.subscribe(() => {}, { ...input, deviceId: 'offline-account' })
    try {
      await waitFor(() =>
        expect(model.getSnapshot()).toMatchObject({
          detailResolved: false,
          loading: false,
          error: expect.any(String),
        })
      )
    } finally {
      stopOffline()
    }
  } finally {
    stop()
  }
})

it('keeps an install in flight when returning to the same device and provider', async () => {
  const pending = Promise.withResolvers<unknown>()
  const provider = {
    id: 'install-provider',
    displayName: 'Install provider',
    availability: { status: 'dependency_missing' },
    dependencies: [{ alias: 'package', status: 'missing' }],
  } as Parameters<ReturnType<typeof createConnectionSettingsModel>['install']>[0]
  const installConnectionDependencies = vi.fn(() => pending.promise)
  const input = {
    api: {
      connectionProviders: async () => ({ items: [provider] }),
      installConnectionDependencies,
    } as unknown as StandInExecutorApi,
    deviceId: 'first',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  const selectDevice = (deviceId: string) => model.subscribe(() => {}, { ...input, deviceId })
  try {
    model.setView(provider.id)
    const attempt = model.install(provider)
    selectDevice('second')()
    const stopReturning = selectDevice('first')
    try {
      await waitFor(() => expect(model.getSnapshot().detailResolved).toBe(true))
      expect(model.getSnapshot().loading).toBe(true)
      await model.install(provider)
      expect(installConnectionDependencies).toHaveBeenCalledTimes(1)
      pending.resolve(undefined)
      await attempt
      await waitFor(() => expect(model.getSnapshot().loading).toBe(false))
    } finally {
      stopReturning()
    }
  } finally {
    pending.resolve(undefined)
    stop()
  }
})

it('enables disabled dependencies and disabled local connection plugins inline', async () => {
  const pendingDep = Promise.withResolvers<unknown>()
  const disabledDepProvider = {
    id: '@wegent/dsh-connection-dingtalk/dingtalk',
    displayName: 'DingTalk',
    resourceKinds: ['group'],
    availability: { status: 'dependency_disabled' },
    dependencies: [{ alias: 'dingtalk', status: 'disabled' }],
  }
  const disabledPluginProvider = {
    id: '@wegent/dsh-connection-runtime/email',
    packageName: '@wegent/dsh-connection-runtime',
    displayName: 'Email',
    resourceKinds: ['inbox'],
    availability: { status: 'plugin_disabled' },
    dependencies: [],
  }
  const enableConnectionDependencies = vi.fn(() => pendingDep.promise)
  const enableConnectionPlugin = vi.fn().mockResolvedValue({ success: true })
  const api = {
    connectionProviders: vi.fn(async (_deviceId: string, options?: { providerId?: string }) => ({
      items:
        options?.providerId === disabledDepProvider.id
          ? [disabledDepProvider]
          : options?.providerId === disabledPluginProvider.id
            ? [disabledPluginProvider]
            : [disabledDepProvider, disabledPluginProvider],
    })),
    enableConnectionDependencies,
    enableConnectionPlugin,
  } as unknown as StandInExecutorApi
  const input = {
    api,
    deviceId: 'local',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  try {
    model.setView(disabledDepProvider.id)
    const depAttempt = model.enableDependencies(disabledDepProvider)
    expect(model.getSnapshot()).toMatchObject({ enabling: true, installing: false, loading: true })
    expect(model.getSnapshot().pendingOperations.get(disabledDepProvider.id)).toBe('enabling')
    pendingDep.resolve({ success: true })
    await depAttempt
    expect(enableConnectionDependencies).toHaveBeenCalledExactlyOnceWith(
      'local',
      disabledDepProvider.id,
      ['dingtalk']
    )

    model.setView(disabledPluginProvider.id)
    await model.enablePlugin(disabledPluginProvider)
    expect(enableConnectionPlugin).toHaveBeenCalledExactlyOnceWith(
      'local',
      disabledPluginProvider.id,
      '@wegent/dsh-connection-runtime'
    )
  } finally {
    pendingDep.resolve(undefined)
    stop()
  }
})

it('refreshes the catalog directory when returning to the list before an enable completes', async () => {
  const pendingEnable = Promise.withResolvers<unknown>()
  let enabled = false
  const makeProvider = () => ({
    id: '@wegent/dsh-connection-runtime/email',
    packageName: '@wegent/dsh-connection-runtime',
    displayName: 'Email',
    resourceKinds: ['inbox'],
    availability: { status: enabled ? 'ready' : 'plugin_disabled' },
    dependencies: [],
  })
  const api = {
    connectionProviders: vi.fn(async (_deviceId: string, options?: { catalogSource?: string }) => ({
      items: options?.catalogSource === 'account' ? [] : [makeProvider()],
    })),
    enableConnectionPlugin: vi.fn(async () => {
      await pendingEnable.promise
      enabled = true
      return { success: true }
    }),
  } as unknown as StandInExecutorApi
  const input = {
    api,
    deviceId: 'local',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  try {
    await waitFor(() =>
      expect(model.getSnapshot().providers[0]?.availability.status).toBe('plugin_disabled')
    )
    const provider = model.getSnapshot().providers[0]
    model.setView(provider.id)
    const attempt = model.enablePlugin(provider)
    model.setView(null)
    expect(model.getSnapshot().pendingOperations.get(provider.id)).toBe('enabling')
    const stopOther = model.subscribe(() => {}, { ...input, deviceId: 'cloud-1' })
    expect(model.getSnapshot().pendingOperations.size).toBe(0)
    stopOther()
    const stopBack = model.subscribe(() => {}, input)
    try {
      expect(model.getSnapshot().pendingOperations.get(provider.id)).toBe('enabling')
      pendingEnable.resolve(undefined)
      await attempt
      await waitFor(() =>
        expect(model.getSnapshot().providers[0]?.availability.status).toBe('ready')
      )
      expect(model.getSnapshot().pendingOperations.size).toBe(0)
    } finally {
      stopBack()
    }
  } finally {
    pendingEnable.resolve(undefined)
    stop()
  }
})

it('reuses an in-flight cloud catalog query across quick exit/reopen and across reopened models', async () => {
  const pendingAccount = Promise.withResolvers<{ items: unknown[] }>()
  let accountCalls = 0
  const provider = {
    id: 'sync-provider',
    displayName: 'Sync provider',
    resourceKinds: ['group'],
    availability: { status: 'unchecked' },
    dependencies: [],
  }
  const api = {
    connectionProviders: vi.fn(async (_deviceId: string, options?: { checkAccounts?: boolean }) => {
      if (options?.checkAccounts) {
        accountCalls += 1
        return pendingAccount.promise
      }
      return { items: [provider] }
    }),
  } as unknown as StandInExecutorApi
  const input = {
    api,
    deviceId: 'cloud-1',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const firstModel = createConnectionSettingsModel(input, false)
  const stopFirst = firstModel.subscribe(() => {}, input)
  try {
    firstModel.setView(provider.id)
    await waitFor(() => expect(accountCalls).toBe(1))
    // Quickly exit back to the list and reopen the same provider while the query is still in flight.
    firstModel.setView(null)
    firstModel.setView(provider.id)
    await waitFor(() => expect(firstModel.getSnapshot().accountLoading).toBe(true))
    expect(accountCalls).toBe(1)

    // Even closing the entire drawer (destroying the model) and reopening must reuse the same query.
    stopFirst()
    const secondModel = createConnectionSettingsModel(input, false)
    const stopSecond = secondModel.subscribe(() => {}, input)
    try {
      secondModel.setView(provider.id)
      await waitFor(() => expect(secondModel.getSnapshot().accountLoading).toBe(true))
      expect(accountCalls).toBe(1)

      pendingAccount.resolve({
        items: [{ ...provider, availability: { status: 'ready' } }],
      })
      await waitFor(() =>
        expect(secondModel.getSnapshot().provider?.availability.status).toBe('ready')
      )
      expect(accountCalls).toBe(1)
    } finally {
      stopSecond()
    }
  } finally {
    pendingAccount.resolve({ items: [] })
    stopFirst()
  }
})

it('reuses the still-running catalog query on retry after the 15s frontend timeout', async () => {
  vi.useFakeTimers()
  const pendingAccount = Promise.withResolvers<{ items: unknown[] }>()
  let accountCalls = 0
  const provider = {
    id: 'slow-provider',
    displayName: 'Slow provider',
    resourceKinds: ['group'],
    availability: { status: 'unchecked' },
    dependencies: [],
  }
  const api = {
    connectionProviders: vi.fn(async (_deviceId: string, options?: { checkAccounts?: boolean }) => {
      if (options?.checkAccounts) {
        accountCalls += 1
        return pendingAccount.promise
      }
      return { items: [provider] }
    }),
  } as unknown as StandInExecutorApi
  const input = {
    api,
    deviceId: 'cloud-1',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  try {
    model.setView(provider.id)
    await vi.waitFor(() => expect(accountCalls).toBe(1))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(model.getSnapshot().error).toBeTruthy()

    const retry = model.reload()
    expect(accountCalls).toBe(1)
    pendingAccount.resolve({
      items: [{ ...provider, availability: { status: 'ready' } }],
    })
    await retry
    expect(model.getSnapshot().provider?.availability.status).toBe('ready')
    expect(accountCalls).toBe(1)
  } finally {
    pendingAccount.resolve({ items: [] })
    stop()
    vi.useRealTimers()
  }
})

it('invalidates a stale in-flight directory query and fetches fresh state after enabling a plugin', async () => {
  const staleDirectory = Promise.withResolvers<{ items: unknown[] }>()
  const pendingEnable = Promise.withResolvers<unknown>()
  let enabled = false
  let deviceCatalogCalls = 0
  const makeProvider = () => ({
    id: '@wegent/dsh-connection-runtime/email',
    packageName: '@wegent/dsh-connection-runtime',
    displayName: 'Email',
    resourceKinds: ['inbox'],
    availability: { status: enabled ? 'ready' : 'plugin_disabled' },
    dependencies: [],
  })
  const api = {
    connectionProviders: vi.fn(
      async (_deviceId: string, options?: { catalogSource?: string; providerId?: string }) => {
        if (options?.catalogSource === 'account') return { items: [] }
        if (!options?.providerId) {
          deviceCatalogCalls += 1
          if (deviceCatalogCalls === 2) return staleDirectory.promise
        }
        return { items: [makeProvider()] }
      }
    ),
    enableConnectionPlugin: vi.fn(async () => {
      await pendingEnable.promise
      enabled = true
      return { success: true }
    }),
  } as unknown as StandInExecutorApi
  const input = {
    api,
    deviceId: 'local',
    locale: 'en',
    timeTitle: 'Time',
    projectsTitle: 'Projects',
    unavailableTitle: 'Unavailable',
  }
  const model = createConnectionSettingsModel(input, false)
  const stop = model.subscribe(() => {}, input)
  try {
    await waitFor(() =>
      expect(model.getSnapshot().providers[0]?.availability.status).toBe('plugin_disabled')
    )
    const provider = model.getSnapshot().providers[0]
    model.setView(provider.id)
    const attempt = model.enablePlugin(provider)
    model.setView(null)
    await waitFor(() => expect(deviceCatalogCalls).toBe(2))

    pendingEnable.resolve(undefined)
    await attempt

    await waitFor(() => expect(deviceCatalogCalls).toBe(3))
    await waitFor(() => expect(model.getSnapshot().providers[0]?.availability.status).toBe('ready'))
    // Late settlement of the stale pre-mutation query must not overwrite the fresh state.
    staleDirectory.resolve({
      items: [{ ...makeProvider(), availability: { status: 'plugin_disabled' } }],
    })
    await Promise.resolve()
    expect(model.getSnapshot().providers[0]?.availability.status).toBe('ready')
  } finally {
    staleDirectory.resolve({ items: [] })
    pendingEnable.resolve(undefined)
    stop()
  }
})

it('renders inline enable and refresh actions for disabled and unavailable connection plugins', async () => {
  const enableConnectionPlugin = vi.fn().mockResolvedValue({ success: true })
  const connectionProviders = vi.fn(async () => ({
    items: [
      {
        id: '@wegent/dsh-connection-runtime/email',
        packageName: '@wegent/dsh-connection-runtime',
        displayName: 'Email',
        resourceKinds: ['inbox'],
        availability: { status: 'plugin_disabled' },
        dependencies: [],
      },
      {
        id: '@wegent/dsh-connection-dingtalk/dingtalk',
        displayName: 'DingTalk',
        resourceKinds: ['group'],
        availability: { status: 'plugin_unavailable' },
        dependencies: [],
      },
    ],
  }))
  const api = {
    connectionProviders,
    enableConnectionPlugin,
  } as unknown as StandInExecutorApi
  const user = userEvent.setup()
  const { rerender } = render(
    <StandInConnectionSettings
      role={newStandInPrimaryRole('local')}
      projects={[]}
      api={api}
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  await user.click(
    await screen.findByTestId('stand-in-add-@wegent/dsh-connection-runtime/email-connection')
  )
  const enableButton = await screen.findByTestId(
    'stand-in-enable-plugin-@wegent/dsh-connection-runtime/email'
  )
  await user.click(enableButton)
  expect(enableConnectionPlugin).toHaveBeenCalledExactlyOnceWith(
    'local',
    '@wegent/dsh-connection-runtime/email',
    '@wegent/dsh-connection-runtime'
  )

  rerender(
    <StandInConnectionSettings
      role={newStandInPrimaryRole('local')}
      projects={[]}
      api={
        {
          ...api,
          connectionProviders: vi.fn(async () => ({
            items: [
              {
                id: '@wegent/dsh-connection-runtime/email',
                packageName: '@wegent/dsh-connection-runtime',
                displayName: 'Email',
                resourceKinds: ['inbox'],
                availability: { status: 'plugin_unavailable' },
                dependencies: [],
              },
            ],
          })),
        } as unknown as StandInExecutorApi
      }
      deviceId="local"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  expect(
    await screen.findByTestId('stand-in-enable-plugin-@wegent/dsh-connection-runtime/email')
  ).toBeInTheDocument()

  rerender(
    <StandInConnectionSettings
      role={newStandInPrimaryRole('cloud')}
      projects={[]}
      api={api}
      deviceId="cloud"
      localDeviceId="local"
      disabled={false}
      onChange={() => {}}
    />
  )
  expect(
    screen.queryByTestId('stand-in-enable-plugin-@wegent/dsh-connection-runtime/email')
  ).not.toBeInTheDocument()
  const refreshButton = await screen.findByTestId(
    'stand-in-refresh-provider-@wegent/dsh-connection-runtime/email'
  )
  const callsBeforeRefresh = connectionProviders.mock.calls.length
  await user.click(refreshButton)
  await waitFor(() =>
    expect(connectionProviders.mock.calls.length).toBeGreaterThan(callsBeforeRefresh)
  )
})

it('restores the saved project draft after undoing scope edits on legacy roles', () => {
  const legacy: ProjectSource = {
    enabled: false,
    allProjects: true,
    projects: [],
    excludedProjects: [],
    tags: [],
  }
  expect(effectiveProjectSource(legacy).allProjects).toBe(false)
  const active = updateProjectSource(legacy, { includeIndependentIssues: true }, legacy)
  expect(active).toMatchObject({ enabled: true, allProjects: false })
  expect(updateProjectSource(active, { includeIndependentIssues: false }, legacy)).toBe(legacy)

  const scoped: ProjectSource = {
    ...legacy,
    enabled: true,
    excludedProjects: [
      { id: 'same', store: 'local' },
      { id: 'same', store: 'cloud' },
    ],
  }
  const all = updateProjectSource(scoped, { excludedProjects: [] }, scoped)
  expect(all.excludedProjects).toHaveLength(0)
  expect(
    updateProjectSource(all, { excludedProjects: [...scoped.excludedProjects].reverse() }, scoped)
  ).toBe(scoped)
})

it('adopts a refreshed DingTalk boundary after saving a project while retaining edited email', () => {
  const dingtalk = {
    providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
    id: 'group',
    profile: 'test-account',
    name: 'Test group',
    kind: 'group',
    policy: { automatic: true, askBeforeAct: true },
    enabledAfter: '2026-11-27T08:00:00Z',
  }
  const original = {
    ...newStandInPrimaryRole('local'),
    connections: [dingtalk],
    enabledAfter: dingtalk.enabledAfter,
  }
  const mailbox = { ...dingtalk, providerId: 'email', id: 'inbox', kind: 'mailbox' }
  const draft = {
    ...original,
    prompt: 'Unsaved instructions',
    collaboration: { ...original.collaboration, allProjects: true, enabled: true },
    connections: [dingtalk, mailbox],
  }
  const accepted = {
    ...original,
    collaboration: draft.collaboration,
    enabledAfter: '2026-11-27T08:05:00Z',
    connections: [{ ...dingtalk, enabledAfter: '2026-11-27T08:05:00Z' }],
  }

  const remaining = rebaseConnectionDraft(draft, original, accepted, 'projects')

  expect(hasConnectionDraft(remaining, accepted, dingtalk.providerId)).toBe(false)
  expect(remaining.connections).toEqual([...accepted.connections, mailbox])
  expect(remaining.enabledAfter).toBe(accepted.enabledAfter)
  expect(remaining.prompt).toBe(draft.prompt)

  const unconnected = newStandInPrimaryRole('local')
  const savedProject = { ...unconnected, collaboration: accepted.collaboration }
  expect(rebaseConnectionDraft(savedProject, unconnected, savedProject, 'projects')).toStrictEqual(
    savedProject
  )
})

it('confirms before dropping an unsaved scope on Back and allows explicit discard', async () => {
  const initial = newStandInPrimaryRole('local')
  function Editor() {
    const navigation = useRef<StandInConnectionNavigationHandle>(null)
    const [draft, setDraft] = useState(initial)
    const [saved, setSaved] = useState(initial)
    return (
      <>
        <button type="button" onClick={() => navigation.current?.back()}>
          Back
        </button>
        <button type="button" onClick={() => navigation.current?.discardScope()}>
          Discard
        </button>
        <button
          type="button"
          onClick={() => {
            setSaved(draft)
            navigation.current?.returnToScopeList()
          }}
        >
          Save
        </button>
        <StandInConnectionSettings
          ref={navigation}
          role={draft}
          savedConfiguration={saved}
          disabled={false}
          deviceId="local"
          localDeviceId="local"
          projects={[]}
          onChange={setDraft}
        />
      </>
    )
  }

  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByTestId('stand-in-add-projects-connection'))
  const add = () => user.click(screen.getByTestId('stand-in-project-add-scope'))
  const all = () => user.click(screen.getByTestId('stand-in-all-projects'))
  const row = 'stand-in-project-open-scope-projects'

  await add()
  await all()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.getByTestId('stand-in-scope-discard')).toBeVisible()
  await user.click(screen.getByTestId('stand-in-scope-keep-editing'))
  expect(screen.queryByTestId('stand-in-scope-discard')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-processing-settings')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(screen.getByTestId('stand-in-scope-discard'))
  expect(screen.queryByTestId(row)).not.toBeInTheDocument()
  await add()
  await all()
  await user.click(screen.getByRole('button', { name: 'Discard' }))
  expect(screen.queryByTestId('stand-in-scope-discard')).not.toBeInTheDocument()
  expect(screen.queryByTestId(row)).not.toBeInTheDocument()
  await add()
  await all()
  await user.click(screen.getByRole('button', { name: 'Save' }))
  expect(screen.getByTestId(row)).toBeVisible()
  await user.click(screen.getByTestId(`${row}-remove`))
  expect(screen.getByTestId(`${row}-pending-removal`)).toBeVisible()
  await user.click(screen.getByTestId(`${row}-undo-remove`))
  expect(screen.getByTestId(row)).toBeVisible()
  expect(screen.queryByTestId(`${row}-pending-removal`)).not.toBeInTheDocument()
})

it.each(['github', 'gitlab'])(
  'binds %s repository drafts to the authenticated account',
  async platform => {
    const providerId = '@wegent/dsh-connection-git/' + platform
    const account = {
      providerId,
      profile: JSON.stringify(['https://' + platform + '.com', '7']),
      id: 'personal',
      kind: 'personal',
      name: 'Test account',
    }
    const repository = { ...account, kind: 'repository', id: '42', name: 'team/repository' }
    const foreign = {
      ...repository,
      profile: JSON.stringify(['https://' + platform + '.com', '8']),
    }
    const search = vi
      .fn<StandInExecutorApi['searchConnectionResources']>()
      .mockResolvedValueOnce({ items: [account], hasMore: false })
      .mockResolvedValueOnce({ items: [foreign, repository], hasMore: false })
      .mockResolvedValueOnce({
        items: [],
        hasMore: false,
        availability: { status: 'auth_required' },
      })
    const onChange = vi.fn()
    const initial = { role: newStandInPrimaryRole('test-device'), disabled: false, onChange }
    const model = createGitConnectionsModel(
      { searchConnectionResources: search } as unknown as StandInExecutorApi,
      'test-device',
      providerId,
      initial
    )
    const unsubscribe = model.subscribe(() => {}, initial)
    try {
      await waitFor(() => expect(model.getSnapshot().accountStatus).toBe('ready'))
      model.set('kind', 'repository')
      await model.search()
      expect(model.getSnapshot().items).toEqual([repository])
      model.changeScope([], [foreign, repository])
      expect(onChange.mock.lastCall?.[0].connections).toEqual([expect.objectContaining(repository)])
      await model.search()
      expect(model.getSnapshot()).toMatchObject({
        accountStatus: 'signed_out',
        accounts: [],
        items: [],
      })
      model.changeScope([], [account])
      expect(onChange).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  }
)

it('restores a saved specific Git source instead of broadening it after reopening the draft', async () => {
  const providerId = '@wegent/dsh-connection-git/gitlab'
  const profile = JSON.stringify(['https://gitlab.com', '7'])
  const resource = { providerId, profile, id: '42', kind: 'repository', name: 'team/repo' }
  const saved = {
    ...resource,
    collectionKey: 'verified-issue-only',
    configurationSummary: 'Issue #2',
    policy: { automatic: false, askBeforeAct: true },
  }
  const search = vi
    .fn<StandInExecutorApi['searchConnectionResources']>()
    .mockResolvedValueOnce({ items: [{ ...resource, id: 'personal', kind: 'personal' }] })
    .mockResolvedValueOnce({ items: [resource] })
  const onChange = vi.fn()
  const initial = {
    role: newStandInPrimaryRole('test-device'),
    savedConnections: [saved],
    disabled: false,
    onChange,
  }
  const model = createGitConnectionsModel(
    { searchConnectionResources: search } as unknown as StandInExecutorApi,
    'test-device',
    providerId,
    initial
  )
  const unsubscribe = model.subscribe(() => {}, initial)
  try {
    await waitFor(() => expect(model.getSnapshot().accountStatus).toBe('ready'))
    model.set('kind', 'repository')
    await model.search()
    model.changeScope([], [resource])
    expect(onChange.mock.lastCall?.[0].connections).toEqual([saved])
    const previous = { ...saved, policy: { ...saved.policy, immediate: false } }
    const draft = { ...initial, role: { ...initial.role, connections: [previous] } }
    const leave = model.subscribe(() => {}, draft)
    try {
      model.changeScope([previous])
      model.changeScope([], [resource])
      expect(onChange.mock.lastCall?.[0].connections).toEqual([previous])
    } finally {
      leave()
    }
  } finally {
    unsubscribe()
  }
})

it('matches account IDs and preserves the installation-local owner', () => {
  expect(isStandInBindingOwner(1, 1)).toBe(true)
  expect(isStandInBindingOwner(1, 2)).toBe(false)
  expect(isStandInBindingOwner(1, 0)).toBe(false)
  expect(isStandInBindingOwner(0, 0)).toBe(true)
  expect(isStandInBindingOwner(0, 2)).toBe(true)
})

it.each([true, false])(
  'preserves the binding behavior for requireSetupConfirmation=%s',
  async requireSetupConfirmation => {
    const settings: PersonalStandInSettings = {
      version: 1,
      executionDeviceId: 'local',
      userId: account.userId,
      roles: [],
    }
    const binding = vi
      .fn<StandInExecutorApi['binding']>()
      .mockResolvedValueOnce({ status: 'unbound', version: 2, target: null })
      .mockResolvedValueOnce({
        status: 'activating',
        version: 3,
        target: { ...account, deviceId: 'local' },
      })
      .mockResolvedValueOnce({
        status: 'active',
        version: 4,
        target: { ...account, deviceId: 'local' },
      })
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockResolvedValue(settings)
    const services = {
      standInApi: { binding, lifecycle, personalGet: async () => settings },
      getLocalRuntimeSidebarIdentity: async () =>
        ({ deviceId: 'local', runtimeInstanceId: 'instance', provenance: 'local-ipc' }) as const,
    } as unknown as WorkbenchServices
    const { result } = renderHook(() =>
      useStandInInstance(services, account.userId, devices, true, true, account.backendUrl, {
        requireSetupConfirmation,
      })
    )

    if (requireSetupConfirmation) {
      await waitFor(() => expect(result.current.setupTarget?.deviceId).toBe('local'))
      expect(result.current.binding?.status).toBe('unbound')
      expect(binding.mock.calls).toEqual([['local']])
      expect(lifecycle).not.toHaveBeenCalled()
      await act(() => result.current.setup())
    }

    await waitFor(() => expect(result.current.binding?.status).toBe('active'))
    expect(binding.mock.calls.slice(1)).toEqual([
      ['local', 'prepareBind', 2, { ...account, deviceId: 'local' }],
      ['local', 'completeActivation', 3],
    ])
    expect(lifecycle).toHaveBeenCalledExactlyOnceWith(account.userId, 'local', 'start')
  }
)

it.each([
  ['deviceId=local', 'local', undefined],
  ['deviceId=cloud&profileId=%40primary&settingsRequest=1', 'cloud', undefined],
  ['deviceId=other', undefined, 'forbidden'],
  ['deviceId=cloud&userId=2&settingsRequest=1', undefined, 'forbidden'],
  ['deviceId=cloud&profileId=missing&settingsRequest=1', undefined, 'not_found'],
  ['deviceId=cloud&profileId=reviewer&settingsRequest=1', 'cloud', undefined],
  ['deviceId=cloud', undefined, 'ambiguous'],
])(
  'resolves legacy link %s before binding an unbound assistant',
  async (query, expected, error) => {
    const settings: PersonalStandInSettings = {
      version: 0,
      executionDeviceId: 'local',
      userId: account.userId,
      roles: [],
    }
    const binding = vi
      .fn<StandInExecutorApi['binding']>()
      .mockResolvedValueOnce({ status: 'unbound', version: 0, target: null })
      .mockImplementationOnce(async (_id, _action, _version, target) => ({
        status: 'activating',
        version: 1,
        target: target ?? null,
      }))
      .mockResolvedValueOnce({
        status: 'active',
        version: 2,
        target: expected ? { ...account, deviceId: expected } : null,
      })
    const lifecycle = vi.fn(async () => settings)
    const personalGet = vi.fn(async (_userId: number, deviceId: string) => ({
      ...settings,
      executionDeviceId: deviceId,
      roles: deviceId === 'cloud' ? [newStandInRole(deviceId, 'reviewer')] : [],
    }))
    const services = {
      standInApi: { binding, lifecycle, personalGet },
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
    } as unknown as WorkbenchServices
    const cloudDevices: DeviceInfo[] = [
      {
        id: 2,
        device_id: 'cloud',
        name: 'Cloud',
        device_type: 'cloud',
        bind_shell: 'claudecode',
        status: 'online',
        is_default: true,
      },
    ]
    const entry = parseStandInEntry(`/stand-in?${query}`)
    const { result } = renderHook(() =>
      useStandInInstance(services, account.userId, cloudDevices, true, true, account.backendUrl, {
        requireSetupConfirmation: false,
        entry,
      })
    )

    if (error) {
      await waitFor(() => expect(result.current.entryError).toBe(error))
      expect(result.current.binding?.status).toBe('unbound')
      expect(binding.mock.calls).toEqual([['local']])
      expect(lifecycle).not.toHaveBeenCalled()
      if (error === 'forbidden') expect(personalGet).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(result.current.binding?.status).toBe('active'))
      expect(result.current.binding?.target).toEqual({ ...account, deviceId: expected })
      expect(lifecycle).toHaveBeenCalledExactlyOnceWith(account.userId, expected, 'start')
    }
  }
)

it('keeps old inbox items hidden while the same owner and device load on a new connection', async () => {
  const item: StandInInboxWork = {
    id: 'work',
    taskId: 'task',
    roleId: 'role',
    title: 'First connection only',
    source: {
      providerId: 'test',
      id: 'source',
      profile: 'profile',
      name: 'Source',
      kind: 'message',
      policy: { automatic: false, askBeforeAct: true },
    },
    status: 'pending',
    updatedAt: '2026-11-18T00:00:00Z',
    messageCount: 0,
    latestMessage: null,
  }
  const inbox = vi
    .fn<StandInExecutorApi['inbox']>()
    .mockResolvedValueOnce({ items: [item], sourceErrors: [] })
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce({ items: [], sourceErrors: [] })
  const api = { inbox } as unknown as StandInExecutorApi
  const { result, rerender } = renderHook(
    ({ connection }) => useStandInInbox(api, 1, 'device', true, connection),
    { initialProps: { connection: 'https://first.example' } }
  )
  await waitFor(() => expect(result.current.items).toEqual([item]))

  rerender({ connection: 'https://second.example' })
  expect(result.current.items).toEqual([])
  expect(result.current.scope).toBeUndefined()

  act(() => result.current.refresh())
  await waitFor(() => expect(result.current.scope).toBeDefined())
  expect(result.current.items).toEqual([])
})

it('paginates email accounts on demand and verifies off-page bound mailboxes by exact ID', async () => {
  const page1Account = {
    id: 'acc-1',
    email: 'first@example.com',
    username: 'first@example.com',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  }
  const page2Account = {
    id: 'acc-2',
    email: 'second@example.com',
    username: 'second@example.com',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  }
  const page3Account = {
    id: 'acc-3',
    email: 'third@example.com',
    username: 'third@example.com',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  }
  let releaseBoundLookup: (() => void) | undefined
  const boundLookupGate = new Promise<void>(resolve => {
    releaseBoundLookup = resolve
  })
  const emailAccounts = vi.fn(
    async (_deviceId: string, options?: { cursor?: string; limit?: number; ids?: string[] }) => {
      if (options?.ids) {
        await boundLookupGate
        return {
          items: options.ids.includes('acc-2') ? [page2Account] : [],
          hasMore: false,
        }
      }
      if (!options?.cursor) {
        return { items: [page1Account], hasMore: true, nextCursor: 'cursor-page-2' }
      }
      if (options.cursor === 'cursor-page-2') {
        return { items: [page2Account], hasMore: true, nextCursor: 'cursor-page-3' }
      }
      if (options.cursor === 'cursor-page-3') {
        return { items: [page3Account], hasMore: false }
      }
      return { items: [], hasMore: false }
    }
  )
  const role = {
    ...newStandInPrimaryRole(),
    connections: [
      {
        providerId: EMAIL_PROVIDER,
        profile: 'acc-2',
        id: 'INBOX',
        kind: 'inbox',
        name: 'second@example.com',
        policy: { automatic: true, askBeforeAct: true },
      },
      {
        providerId: EMAIL_PROVIDER,
        profile: 'acc-deleted',
        id: 'INBOX',
        kind: 'inbox',
        name: 'deleted@example.com',
        policy: { automatic: true, askBeforeAct: true },
      },
    ],
  }
  const input = {
    api: { emailAccounts } as unknown as Pick<
      StandInExecutorApi,
      'emailAccounts' | 'saveEmailAccount' | 'removeEmailAccount'
    >,
    deviceId: 'cloud-device',
    role,
    local: false,
    disabled: false,
    onChange: vi.fn(),
  }
  const model = createEmailConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    // First paint finishes after page 1 without waiting for off-page bound verification.
    await waitFor(() => expect(model.getSnapshot().accountsReady).toBe(true))
    const firstPaint = model.getSnapshot()
    expect(firstPaint.accounts).toEqual([page1Account])
    expect(firstPaint.error).toBeNull()
    expect(firstPaint.hasMore).toBe(true)
    expect(firstPaint.checkedBoundIds.has('acc-deleted')).toBe(false)
    expect(emailAccounts).toHaveBeenNthCalledWith(1, 'cloud-device', { limit: 50 })

    // Releasing background bound verification updates ID lookups without reallocating the page window.
    releaseBoundLookup?.()
    await waitFor(() => expect(model.getSnapshot().checkedBoundIds.has('acc-deleted')).toBe(true))
    const initial = model.getSnapshot()
    expect(initial.accounts).toBe(firstPaint.accounts)
    expect(initial.knownAccountIds.has('acc-2')).toBe(true)
    expect(initial.knownAccountIds.has('acc-deleted')).toBe(false)
    expect(initial.checkedBoundIds.has('acc-deleted')).toBe(true)
    expect(emailAccounts).toHaveBeenCalledTimes(2)
    expect(emailAccounts).toHaveBeenNthCalledWith(2, 'cloud-device', {
      ids: ['acc-2', 'acc-deleted'],
    })

    // Form edits reuse the projected catalog references in O(1) without re-merging or rebuilding ID indexes.
    model.set('adding', true)
    model.set('form', current => ({ ...current, email: 'draft@example.com' }))
    model.set('form', current => ({ ...current, password: 'draft-password' }))
    const afterFormInput = model.getSnapshot()
    expect(afterFormInput.dirty).toBe(true)
    expect(afterFormInput.accounts).toBe(initial.accounts)
    expect(afterFormInput.knownAccountIds).toBe(initial.knownAccountIds)
    expect(afterFormInput.checkedBoundIds).toBe(initial.checkedBoundIds)
    expect(emailAccounts).toHaveBeenCalledTimes(2)

    await model.loadMore()
    const afterLoadMore = model.getSnapshot()
    expect(afterLoadMore.accounts).toEqual([page1Account, page2Account])
    expect(afterLoadMore.totalLoadedCount).toBe(2)
    expect(afterLoadMore.hasMore).toBe(true)
    expect(afterLoadMore.hasPreviousWindow).toBe(false)
    expect(afterLoadMore.hasNextWindow).toBe(false)
    expect(emailAccounts).toHaveBeenNthCalledWith(3, 'cloud-device', {
      cursor: 'cursor-page-2',
      limit: 50,
    })

    // Loading a 3rd page appends a chunk without copying page 1 and keeps the rendered window bounded to 2 pages.
    await model.loadMore()
    const afterPage3 = model.getSnapshot()
    expect(afterPage3.accounts).toEqual([page2Account, page3Account])
    expect(afterPage3.totalLoadedCount).toBe(3)
    expect(afterPage3.hasMore).toBe(false)
    expect(afterPage3.hasPreviousWindow).toBe(true)
    expect(afterPage3.hasNextWindow).toBe(false)
    expect(afterPage3.knownAccountIds.has('acc-1')).toBe(true)
    expect(afterPage3.knownAccountIds.has('acc-3')).toBe(true)
    expect(emailAccounts).toHaveBeenNthCalledWith(4, 'cloud-device', {
      cursor: 'cursor-page-3',
      limit: 50,
    })

    // Navigating the bounded render window reuses loaded page chunks with zero extra API calls.
    model.showPreviousWindow()
    const shiftedBack = model.getSnapshot()
    expect(shiftedBack.accounts).toEqual([page1Account, page2Account])
    expect(shiftedBack.hasPreviousWindow).toBe(false)
    expect(shiftedBack.hasNextWindow).toBe(true)
    model.showNextWindow()
    const shiftedForward = model.getSnapshot()
    expect(shiftedForward.accounts).toEqual([page2Account, page3Account])
    expect(shiftedForward.hasPreviousWindow).toBe(true)
    expect(shiftedForward.hasNextWindow).toBe(false)
    expect(emailAccounts).toHaveBeenCalledTimes(4)

    // Subsequent keystrokes after pagination also preserve the bounded window references.
    model.set('form', current => ({
      ...current,
      imap: { ...current.imap, host: 'imap.example.com' },
    }))
    const afterPostPageEdit = model.getSnapshot()
    expect(afterPostPageEdit.accounts).toBe(shiftedForward.accounts)
    expect(afterPostPageEdit.knownAccountIds).toBe(shiftedForward.knownAccountIds)
    expect(afterPostPageEdit.checkedBoundIds).toBe(shiftedForward.checkedBoundIds)
  } finally {
    unsubscribe()
  }

  // Large off-page binding sets cap background verification to 1 batch, isolate batch failures from first paint, and verify on demand.
  let failBoundLookup = true
  const faultIsolatedApi = vi.fn(
    async (_deviceId: string, options?: { cursor?: string; limit?: number; ids?: string[] }) => {
      if (options?.ids) {
        if (failBoundLookup) throw new Error('temporary_lookup_error')
        return {
          items: options.ids.includes('acc-bound-115')
            ? [{ ...page2Account, id: 'acc-bound-115', email: 'bound115@example.com' }]
            : [],
          hasMore: false,
        }
      }
      return { items: [page1Account], hasMore: true, nextCursor: 'cursor-page-2' }
    }
  )
  const manyBoundRole = {
    ...newStandInPrimaryRole(),
    connections: Array.from({ length: 120 }, (_, index) => ({
      providerId: EMAIL_PROVIDER,
      profile: `acc-bound-${index + 1}`,
      id: 'INBOX',
      kind: 'inbox' as const,
      name: `bound${index + 1}@example.com`,
      policy: { automatic: true, askBeforeAct: true },
    })),
  }
  const faultInput = {
    api: { emailAccounts: faultIsolatedApi } as unknown as Pick<
      StandInExecutorApi,
      'emailAccounts' | 'saveEmailAccount' | 'removeEmailAccount'
    >,
    deviceId: 'cloud-device-many',
    role: manyBoundRole,
    local: false,
    disabled: false,
    onChange: vi.fn(),
  }
  const faultModel = createEmailConnectionsModel(faultInput)
  const stopFaultModel = faultModel.subscribe(() => {}, faultInput)
  try {
    await waitFor(() => expect(faultModel.getSnapshot().accountsReady).toBe(true))
    await waitFor(() => expect(faultIsolatedApi).toHaveBeenCalledTimes(2))
    // Background verification sent at most 1 batch (100 IDs), and its failure kept first paint healthy without false missing marks.
    expect(faultIsolatedApi.mock.calls[1][1]?.ids?.length).toBe(100)
    expect(faultModel.getSnapshot().error).toBeNull()
    expect(faultModel.getSnapshot().accounts).toEqual([page1Account])
    expect(faultModel.getSnapshot().checkedBoundIds.has('acc-bound-1')).toBe(false)

    // Once transient lookup failure recovers, opening an off-page bound inbox verifies it on demand.
    failBoundLookup = false
    await faultModel.verifyBoundAccount('acc-bound-115')
    expect(faultModel.getSnapshot().knownAccountIds.has('acc-bound-115')).toBe(true)
    expect(faultModel.getSnapshot().checkedBoundIds.has('acc-bound-115')).toBe(true)
    await faultModel.verifyBoundAccount('acc-bound-1')
    expect(faultModel.getSnapshot().knownAccountIds.has('acc-bound-1')).toBe(false)
    expect(faultModel.getSnapshot().checkedBoundIds.has('acc-bound-1')).toBe(true)
  } finally {
    stopFaultModel()
  }
})
