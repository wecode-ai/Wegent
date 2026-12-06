import { beforeEach, expect, test, vi } from 'vitest'

import {
  issueWegentConnectorToken,
  listWegentConnectorApps,
  listWegentInstalledConnectorApps,
} from '@/api/cloud/connectorApps'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { synchronizeConnectorApps } from './connectorAppSync'

vi.mock('@/api/cloud/connectorApps', () => ({
  issueWegentConnectorToken: vi.fn(),
  listWegentConnectorApps: vi.fn(),
  listWegentInstalledConnectorApps: vi.fn(),
}))
vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))

const pendingApp = {
  slug: 'records',
  name: 'Records',
  description: 'Manage records',
  tool_loading_mode: 'lazy',
} as const

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(issueWegentConnectorToken).mockResolvedValue({
    access_token: 'connector-token',
    token_type: 'bearer',
    expires_in: 900,
  })
  vi.mocked(requestLocalExecutor).mockResolvedValue({ changed: true })
})

test.each([
  { pending: [pendingApp], requestsLegacyCatalog: false, emitsGuidance: true },
  { pending: [], requestsLegacyCatalog: false, emitsGuidance: false },
  { pending: undefined, requestsLegacyCatalog: true, emitsGuidance: true },
])('syncs authorization guidance from the available catalog', async args => {
  vi.mocked(listWegentInstalledConnectorApps).mockResolvedValue({
    apps: [],
    authorization_required_apps: args.pending,
  })
  vi.mocked(listWegentConnectorApps).mockResolvedValue([
    {
      ...pendingApp,
      id: 1,
      icon_url: null,
      auth_type: 'oauth2',
      connection: {
        status: 'disconnected',
        external_account_name: null,
        granted_scopes: [],
        expires_at: null,
      },
    },
  ])

  await synchronizeConnectorApps({
    apiBaseUrl: 'https://cloud.example/api',
    token: 'session-token',
    syncRevision: 7,
    isCurrent: () => true,
  })

  expect(listWegentConnectorApps).toHaveBeenCalledTimes(Number(args.requestsLegacyCatalog))
  expect(requestLocalExecutor).toHaveBeenLastCalledWith('runtime.connectors.apps.sync', {
    syncRevision: 7,
    apps: args.emitsGuidance
      ? [
          {
            slug: 'records',
            name: 'Records',
            description: 'Manage records',
            toolLoadingMode: 'lazy',
            tools: [],
            authorizationRequired: true,
          },
        ]
      : [],
  })
})
