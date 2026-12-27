import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { newStandInPrimaryRole, type StandInRole } from '@/api/personalStandIn'
import type { AssistantConnector, AssistantConnectorWatch } from '@/api/cloud/assistantConnectors'
import {
  CloudConnectionContext,
  type CloudConnectionContextValue,
} from '../cloud-connection/CloudConnectionContext'
import { AssistantConnectorWatches } from './AssistantConnectorWatches'
import { StandInConnectionSettings } from './StandInConnectionSettings'
import {
  ASSISTANT_MARKET_VIEW,
  connectionConfigurationChanges,
} from './standInConnectionSettingsModel'

function installation(name: string, watches: AssistantConnectorWatch[]): AssistantConnector {
  return {
    piece: 'sample',
    version: '1.2.3',
    tools: watches.length ? watches.map(watch => watch.name) : ['read'],
    watches,
    app: {
      id: 5,
      slug: 'sample',
      name,
      description: '',
      icon_url: null,
      auth_type: 'none',
      tool_loading_mode: 'lazy',
      connection: {
        status: 'disconnected',
        expires_at: null,
        external_account_name: null,
        granted_scopes: [],
      },
    },
  }
}

function installationList(name: string, watches: AssistantConnectorWatch[] = []) {
  return Response.json({ items: [installation(name, watches)] })
}

function connectionPanel(
  id: string,
  connections?: StandInRole['connections'],
  onChange: (role: StandInRole) => void = vi.fn()
) {
  const cloud = {
    isConnected: true,
    apiBaseUrl: 'https://backend.example/api',
    user: { id: 42 },
    getTokenForAccount: () => 'test',
  } as CloudConnectionContextValue
  const role = { ...newStandInPrimaryRole('local'), id, connections }
  return (
    <CloudConnectionContext value={cloud}>
      <StandInConnectionSettings
        role={role}
        savedConfiguration={role}
        scheduling={{ userId: 42, roleId: id }}
        deviceId="local"
        localDeviceId="local"
        projects={[]}
        disabled={false}
        onChange={onChange}
      />
    </CloudConnectionContext>
  )
}

test('a delayed private installation list cannot replace the next assistant’s connections', async () => {
  const delayed = Promise.withResolvers<Response>()
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    const owner = JSON.parse(String(options?.body)).assistant_id
    return owner === '@primary' ? delayed.promise : installationList(owner)
  })
  try {
    const { rerender } = render(connectionPanel('@primary'))
    await waitFor(() => expect(request).toHaveBeenCalled())
    rerender(connectionPanel('current-assistant'))
    await screen.findByText('current-assistant')
    await act(async () => delayed.resolve(installationList('previous-assistant')))
    expect(screen.queryByText('previous-assistant')).not.toBeInTheDocument()
    expect(screen.getByText('current-assistant')).toBeInTheDocument()
  } finally {
    request.mockRestore()
  }
})

test('opening the installed tab while a summary is in flight keeps the watch editor available', async () => {
  const summary = Promise.withResolvers<Response>()
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (String(url).endsWith('/search')) return Response.json({ items: [], total: 0 })
    if (!JSON.parse(String(options?.body)).include_watches) return summary.promise
    return installationList('Sample', [
      { name: 'read', description: 'Read', mode: 'updated', input_schema: { properties: {} } },
    ])
  })
  try {
    render(connectionPanel('@primary'))
    await waitFor(() => expect(request).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('stand-in-add-marketplace-connection'))
    fireEvent.click(screen.getByTestId('assistant-market-installed'))
    expect(await screen.findByTestId('assistant-watch-open-sample')).toBeEnabled()
    await act(async () => summary.resolve(installationList('Sample')))
    expect(screen.getByTestId('assistant-watch-open-sample')).toBeEnabled()
  } finally {
    request.mockRestore()
  }
})

test('finishing an install on the installed tab keeps existing watch controls available', async () => {
  const installing = Promise.withResolvers<Response>()
  const loading = Promise.withResolvers<Response>()
  const existing = installation('Existing', [
    { name: 'read', description: 'Read', mode: 'updated', input_schema: { properties: {} } },
  ])
  const added = {
    ...installation('Another', []),
    piece: 'another',
    app: { ...existing.app, slug: 'another', name: 'Another' },
  }
  let installed = false
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (String(url).endsWith('/search'))
      return Response.json({
        items: [
          {
            ...added,
            name: 'Another',
            available: true,
            auth_type: 'none',
            revision: 'a'.repeat(64),
            tools: [{ name: 'read', description: 'Read' }],
          },
        ],
        total: 1,
      })
    if (String(url).endsWith('/install')) return installing.promise
    if (!JSON.parse(String(options?.body)).include_watches) return installationList('Existing')
    if (!installed) return loading.promise
    return Response.json({ items: [existing, added] })
  })
  try {
    render(connectionPanel('@primary'))
    fireEvent.click(screen.getByTestId('stand-in-add-marketplace-connection'))
    const choose = await screen.findByTestId('assistant-market-choose-another')
    await waitFor(() => expect(choose).toBeEnabled())
    fireEvent.click(choose)
    fireEvent.click(screen.getByTestId('assistant-market-tool-another-read'))
    fireEvent.click(screen.getByTestId('assistant-market-install-another'))
    fireEvent.click(screen.getByTestId('assistant-market-installed'))
    await act(async () => {
      installed = true
      installing.resolve(Response.json(added))
    })
    await act(async () => loading.resolve(Response.json({ items: [existing] })))
    expect(await screen.findByTestId('assistant-market-app-another')).toBeInTheDocument()
    expect(await screen.findByTestId('assistant-watch-open-sample')).toBeEnabled()
  } finally {
    request.mockRestore()
  }
})

test.each([false, true])(
  'a removed installation’s watches can be deleted individually after the full list loads (reinstalled: %s)',
  async reinstalled => {
    const details = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (String(url).endsWith('/search')) return Response.json({ items: [], total: 0 })
      if (JSON.parse(String(options?.body)).include_watches) return details.promise
      return Response.json({ items: [] })
    })
    const removed = {
      id: 'old-1',
      profile: 'old-sample',
      name: 'Sample',
      kind: 'read',
      providerId: ASSISTANT_MARKET_VIEW,
      policy: { automatic: true, askBeforeAct: true },
    }
    const retained = { ...removed, id: 'old-2' }
    const current = { ...removed, id: 'current', profile: 'sample' }
    const other = { ...removed, id: 'other', providerId: 'other-provider' }
    const keep = reinstalled ? [retained, current] : [retained]
    const connections = [other, removed, ...keep]
    let changed: StandInRole | undefined
    try {
      render(
        connectionPanel('@primary', connections, role => {
          changed = role
        })
      )
      await waitFor(() =>
        expect(screen.queryByTestId('assistant-market-summary')).not.toBeInTheDocument()
      )
      fireEvent.click(screen.getByTestId('stand-in-add-marketplace-connection'))
      fireEvent.click(screen.getByTestId('assistant-market-installed'))
      expect(screen.queryByTestId('assistant-watch-removed')).not.toBeInTheDocument()
      await act(async () =>
        details.resolve(
          reinstalled
            ? installationList('Sample', [
                { name: 'read', description: 'Read', input_schema: { properties: {} } },
              ])
            : Response.json({ items: [] })
        )
      )
      const stale = within(await screen.findByTestId('assistant-watch-removed'))
      expect(stale.getAllByRole('button')).toHaveLength(2)
      if (reinstalled) {
        expect(
          within(screen.getByTestId('assistant-market-app-sample')).getByTestId(
            'assistant-watch-remove-current'
          )
        ).toBeEnabled()
      }
      fireEvent.click(stale.getByTestId('assistant-watch-remove-old-1'))
      expect(
        connectionConfigurationChanges({ connections }, changed, ASSISTANT_MARKET_VIEW).connections
      ).toEqual([other, ...keep])
    } finally {
      request.mockRestore()
    }
  }
)

test('a changed release with the same version requires a new tool choice before installing', async () => {
  const offer = {
    piece: 'sample',
    version: '1.2.3',
    name: 'Sample',
    auth_type: 'none',
    available: true,
    tools: [{ name: 'read', description: 'Read' }],
  }
  let revision = 'a'.repeat(64)
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (String(url).endsWith('/search'))
      return Response.json({ items: [{ ...offer, revision }], total: 1 })
    if (String(url).endsWith('/install')) {
      const body = JSON.parse(String(options?.body))
      if (body.revision !== revision) return Response.json({}, { status: 422 })
      if (revision.startsWith('b')) return Response.json(installation('Sample', []))
      revision = 'b'.repeat(64)
      return Response.json({}, { status: 409 })
    }
    return Response.json({ items: [] })
  })
  try {
    render(connectionPanel('@primary'))
    fireEvent.click(screen.getByTestId('stand-in-add-marketplace-connection'))
    const choose = () => screen.getByTestId('assistant-market-choose-sample')
    const install = () => screen.getByTestId('assistant-market-install-sample')
    await waitFor(() => expect(choose()).toBeEnabled())
    fireEvent.click(choose())
    fireEvent.click(screen.getByTestId('assistant-market-tool-sample-read'))
    fireEvent.click(install())
    await waitFor(() => expect(choose()).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.getByTestId('assistant-market-changed')).toBeInTheDocument()
    fireEvent.click(choose())
    expect(install()).toBeDisabled()
    fireEvent.click(screen.getByTestId('assistant-market-tool-sample-read'))
    fireEvent.click(install())
    expect(await screen.findByTestId('assistant-market-app-sample')).toBeInTheDocument()
  } finally {
    request.mockRestore()
  }
})

test('an invalid optional watch ID must never silently broaden a query to the whole list', () => {
  let role = newStandInPrimaryRole('local')
  const onChange = (next: StandInRole) => {
    role = next
  }
  const panel = (watch: AssistantConnectorWatch) => (
    <AssistantConnectorWatches
      role={role}
      disabled={false}
      onChange={onChange}
      item={installation('Sample', [watch])}
    />
  )
  const properties = { id: { type: 'integer', minimum: 1 }, threshold: { type: 'number' } }
  const watch = { name: 'changes', description: 'Changes', input_schema: { properties } }
  const { rerender } = render(panel({ ...watch, mode: 'added_or_updated' }))
  const open = () => fireEvent.click(screen.getByTestId('assistant-watch-open-sample'))
  const add = () => fireEvent.click(screen.getByTestId('assistant-watch-add-sample'))
  open()
  for (const [key, value] of Object.entries({ id: '9007199254740993', threshold: '1e-' })) {
    const input = screen.getByTestId(`assistant-watch-field-sample-${key}`)
    fireEvent.change(input, { target: { value } })
    add()
    expect(role.connections).toBeUndefined()
    fireEvent.change(input, { target: { value: '' } })
  }
  add()
  expect(role.connections?.[0]).toMatchObject({
    kind: 'changes',
    policy: { automatic: true, askBeforeAct: true },
  })
  expect(role.connections?.[0].arguments).toEqual({})
  const additions = {
    name: 'new_items',
    description: 'New items',
    input_schema: { properties: {} },
  }
  rerender(panel({ ...additions, mode: 'added' }))
  open()
  add()
  expect(role.connections?.[1].kind).toBe('new_items')
  expect(role.connections?.[1].arguments).toEqual({})
})
