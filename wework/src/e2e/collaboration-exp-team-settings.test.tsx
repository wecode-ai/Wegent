import { useState } from 'react'
import { createHttpClient } from '@/api/http'
import {
  createPersonalAssistantAccountApi,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { newStandInRole, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { StandInOnboarding } from '@/features/todo/StandInOnboarding'
import { StandInWelcome } from '@/features/todo/StandInWelcome'
import { PersonalAssistantAccountSetup } from '@/features/todo/PersonalAssistantAccountSetup'
import {
  createCollaborationExpCloudRequest,
  migrateCollaborationExpAssistant,
} from '../../e2e/desktop/modules/collaboration-exp-account-setup.mjs'
import {
  COLLABORATION_EXP_RHYTHM_ROLE,
  COLLABORATION_EXP_RHYTHM_MARKER,
} from '../../e2e/desktop/modules/collaboration-exp-rhythm.mjs'
import { createPortal } from 'react-dom'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { verifyCollaborationExpTeamManagement } from '../../e2e/desktop/modules/collaboration-exp-viewport-flows.mjs'
import type { DesktopControlCommand } from '@/extensions/desktop-control-contract'
import type { DesktopControlResult } from './desktop-control-command'
import { runDesktopControlClient } from './automation'

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Fault = 'role' | 'task' | 'issue'

function SettingsPortal({ active, name }: { active: boolean; name: string }) {
  return createPortal(
    <div
      data-testid="stand-in-profile-backdrop"
      inert={!active}
      style={{ display: active ? undefined : 'none' }}
    >
      <aside data-testid="stand-in-profile-panel" role="dialog">
        <input data-testid="stand-in-role-name" defaultValue={name} />
      </aside>
    </div>,
    document.body
  )
}

function ManagementFixture({ fault, onOpen }: { fault?: Fault; onOpen: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <section data-workspace-tab-content="" aria-hidden="false">
        <button
          data-testid="running-role"
          onClick={() => {
            onOpen()
            setOpen(true)
          }}
        >
          Integration assistant
        </button>
      </section>
      <SettingsPortal active={false} name="Integration assistant" />
      {open && (
        <SettingsPortal
          active
          name={fault === 'role' ? 'Another assistant' : 'Integration assistant'}
        />
      )}
    </>
  )
}

function rendererControl(applicationFetch?: typeof fetch) {
  const commands: DesktopControlCommand[] = []
  return {
    commands,
    async command(action: string, selector: string, options: Partial<DesktopControlCommand> = {}) {
      const command = { ...options, id: String(commands.length), action, selector }
      commands.push(command)
      let delivered = false
      let result: DesktopControlResult | undefined
      vi.stubGlobal('fetch', async (url: string, request?: RequestInit) => {
        if (url.includes('/commands?')) {
          if (delivered) return new Response(null, { status: 410 })
          delivered = true
          return Response.json(command)
        }
        if (url.endsWith('/results')) {
          result = JSON.parse(String(request?.body))
          return Response.json({})
        }
        if (url.startsWith('http://127.0.0.1:43111/')) return Response.json({})
        return applicationFetch ? applicationFetch(url, request) : Response.json({})
      })
      await runDesktopControlClient('http://127.0.0.1:43111', 'main')
      if (!result?.ok) throw new Error(result?.error ?? 'Missing renderer control result')
      return result.value ?? ''
    },
  }
}

async function verifyManagement(fault?: Fault) {
  const tasks = ['native-task']
  const issues = ['shared-issue']
  render(
    <ManagementFixture
      fault={fault}
      onOpen={() => {
        if (fault === 'task') tasks.push('unexpected-task')
        if (fault === 'issue') issues.push('unexpected-issue')
      }}
    />
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 100, 30)
  )
  const control = rendererControl()
  await verifyCollaborationExpTeamManagement({
    control,
    runningRole: '[data-testid="running-role"]',
    click: (target: typeof control, selector: string) =>
      target.command('clickWhenEnabled', selector),
    nativeTaskIdentities: async () => [...tasks],
    localIssueIdentities: async () => [...issues],
  })
  return control.commands
}

test('verifies the exact active body-portal role through actual renderer control, ignoring an inactive retained panel', async () => {
  const commands = await verifyManagement()
  expect(
    document.querySelector(
      '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-role-name"]'
    )
  ).toBeNull()
  expect(document.querySelectorAll('[data-testid="stand-in-role-name"]')).toHaveLength(2)
  expect(commands.map(command => command.action)).toEqual([
    'clickWhenEnabled',
    'waitFor',
    'getValue',
  ])
  for (const command of commands.slice(1))
    expect(command.selector).toBe(
      '[data-testid="stand-in-profile-backdrop"]:not([inert]) [data-testid="stand-in-profile-panel"] [data-testid="stand-in-role-name"]'
    )
})

test('rejects the wrong active role even when an inactive portal has the expected name', async () => {
  await expect(verifyManagement('role')).rejects.toThrow('Integration assistant')
})

test.each(['task', 'issue'] as const)(
  'rejects management navigation that unexpectedly creates a %s',
  async fault => {
    await expect(verifyManagement(fault)).rejects.toThrow('unexpected-')
  }
)

function AccountManagementFixture({
  services,
  settings,
}: {
  services: WorkbenchServices
  settings: PersonalStandInSettings
}) {
  return (
    <PersonalAssistantAccountSetup services={services} userId={settings.userId} active>
      {() => (
        <StandInOnboarding
          api={services.standInApi!}
          userId={settings.userId}
          deviceId={settings.executionDeviceId}
          active
          startOnDemand
          configuration={{
            settings,
            loading: false,
            error: null,
            projects: [],
            localDeviceId: settings.executionDeviceId,
            services,
            onSave: async () => {
              throw new Error('Migration must not save onboarding settings')
            },
            onReload: () => {},
          }}
          onOpenConversation={() => {
            throw new Error('Migration must not open a conversation')
          }}
        >
          {(_, launch) => (
            <StandInWelcome
              active
              onSelect={() => {
                throw new Error('Migration must not submit a welcome template')
              }}
              onOpenSettings={launch?.openAdvanced}
            />
          )}
        </StandInOnboarding>
      )}
    </PersonalAssistantAccountSetup>
  )
}

type MigrationFault =
  | 'id'
  | 'name'
  | 'prompt'
  | 'device'
  | 'missing-role'
  | 'extra-role'
  | 'task'
  | 'issue'
  | 'binding'
  | 'team'
  | 'primary'

async function migrateSavedTeam(fault?: MigrationFault) {
  const deviceId = 'electron-collaboration-exp'
  const role = {
    ...newStandInRole(deviceId, COLLABORATION_EXP_RHYTHM_ROLE),
    name: 'Integration assistant',
    prompt: COLLABORATION_EXP_RHYTHM_MARKER,
    enabled: true,
  }
  const sibling = {
    ...newStandInRole(deviceId, 'existing-role'),
    name: 'Existing assistant',
    prompt: 'Preserve this role',
  }
  const settings = {
    userId: 7,
    executionDeviceId: deviceId,
    version: 3,
    roles: [role, sibling],
    primary: {
      enabled: false,
      prompt: 'Preserve the primary prompt',
      preferences: 'Keep primary preferences',
    },
  }
  const originalSettings = structuredClone(settings)
  let binding: { status: string; target: { userId: number; deviceId: string } | null } = {
    status: 'unbound',
    target: null,
  }
  const reads: Array<string | undefined> = []
  const tasks = ['native-task']
  const issues = ['shared-issue']
  let account: PersonalAssistantAccount | null = null
  const imports: unknown[] = []
  const applicationFetch: typeof fetch = async (input, init) => {
    expect(String(input)).toBe('http://127.0.0.1:43112/api/v1/personal-assistant')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer migration-contract-token')
    if (init?.method !== 'POST') reads.push(account?.revision)
    if (init?.method === 'POST') {
      const payload = JSON.parse(String(init.body))
      imports.push(payload)
      account = {
        defaultTeamRef: { name: 'team-0', namespace: 'personal-assistant' },
        revision: 'migrated',
        retiredRoleIds: [],
        definitions: payload.definitions.map(
          (
            definition: { roleId: string; name: string; prompt: string; executionDeviceId: string },
            index: number
          ) => {
            const botRef = { name: 'bot-' + index, namespace: 'personal-assistant' }
            const member = { botRef, role: 'leader' }
            const bot = {
              metadata: { ...botRef, displayName: definition.name },
              spec: {
                execution_policy: { mode: 'fixed', environment_id: definition.executionDeviceId },
              },
            }
            const ghost = { spec: { systemPrompt: definition.prompt } }
            return {
              roleId: definition.roleId,
              team: {
                metadata: {
                  name: 'team-' + index,
                  namespace: 'personal-assistant',
                  displayName: definition.name,
                },
                spec: { collaborationModel: 'solo', members: [member] },
              },
              bot,
              ghost,
              members: [{ member, bot, ghost }],
            }
          }
        ),
      }
      const migratedRole = account.definitions.find(definition => definition.roleId === role.id)!
      if (fault === 'id') migratedRole.roleId = 'another-role'
      if (fault === 'name') migratedRole.team!.metadata.displayName = 'Another assistant'
      if (fault === 'prompt') migratedRole.ghost.spec.systemPrompt = 'Lost prompt'
      if (fault === 'device')
        migratedRole.bot.spec!.execution_policy!.environment_id = 'another-device'
      if (fault === 'missing-role')
        account.definitions = account.definitions.filter(
          definition => definition.roleId !== sibling.id
        )
      if (fault === 'extra-role')
        account.definitions.push({ ...migratedRole, roleId: 'unexpected-role' })
      if (fault === 'task') tasks.push('unexpected-task')
      if (fault === 'issue') issues.push('unexpected-issue')
      if (fault === 'binding') binding = { status: 'active', target: { userId: 7, deviceId } }
      if (fault === 'team') migratedRole.team!.spec.collaborationModel = 'pipeline'
      if (fault === 'primary')
        account.defaultTeamRef = { name: 'wrong-team', namespace: 'personal-assistant' }
    }
    return Response.json({ assistant: account })
  }
  const api = createPersonalAssistantAccountApi(
    createHttpClient({
      baseUrl: 'http://127.0.0.1:43112/api',
      getToken: () => 'migration-contract-token',
    })
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('fetch', applicationFetch)
  const services = {
    personalAssistantAccountApi: api,
    standInApi: {
      personalGet: async (userId: number, requestedDevice: string) => {
        expect(requestedDevice).toBe(deviceId)
        return userId === settings.userId
          ? settings
          : { userId, executionDeviceId: deviceId, roles: [] }
      },
      binding: async () => binding,
      onboarding: async () => ({ state: { completed: false }, reviewTemplate: {} }),
      completeOnboarding: async () => {
        throw new Error('Migration must not acknowledge onboarding through RPC')
      },
      catalog: async () => ({
        models: [
          {
            runtime: 'codex',
            provider: 'fixture',
            model_id: 'configured-model',
            label: 'Configured model',
            is_default: true,
          },
        ],
      }),
      connectionProviders: async () => ({ items: [] }),
    },
    modelApi: { listModels: async () => ({ data: [] }) },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId }),
  } as unknown as WorkbenchServices
  render(<AccountManagementFixture services={services} settings={settings} />)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 100, 30)
  )
  const control = rendererControl(applicationFetch)
  const identities = {
    nativeTaskIdentities: async () => [...tasks],
    localIssueIdentities: async () => [...issues],
  }
  await migrateCollaborationExpAssistant({
    control,
    request: createCollaborationExpCloudRequest(
      { backendUrl: 'http://127.0.0.1:43112', authToken: 'migration-contract-token' },
      10000
    ),
    settings,
    readBinding: async () => binding,
    ...identities,
  })
  expect(settings).toEqual(originalSettings)
  expect(reads).toContain(undefined)
  expect(reads).toContain('migrated')
  expect(document.querySelector('[data-testid="stand-in-welcome"]')).not.toBeNull()
  expect(document.querySelector('[data-testid="stand-in-onboarding"]')).toBeNull()
  expect(imports).toEqual([
    {
      definitions: [
        {
          roleId: '@primary',
          name: expect.any(String),
          prompt: settings.primary.prompt,
          executionDeviceId: deviceId,
        },
        { roleId: role.id, name: role.name, prompt: role.prompt, executionDeviceId: deviceId },
        {
          roleId: sibling.id,
          name: sibling.name,
          prompt: sibling.prompt,
          executionDeviceId: deviceId,
        },
      ],
    },
  ])
  return control
}

test('imports saved native roles as distinct account Teams and opens setup on demand', async () => {
  const control = await migrateSavedTeam()
  expect(
    control.commands
      .filter(command => command.action === 'clickWhenEnabled')
      .map(command => command.selector)
  ).toEqual(['[data-testid="personal-assistant-account-migrate-confirm"]'])
  expect(document.querySelector('[data-testid="personal-assistant-account-setup"]')).toBeNull()
  await control.command('clickWhenEnabled', '[data-testid="stand-in-welcome-advanced"]')
  await control.command('waitFor', '[data-testid="stand-in-onboarding"]', { visible: true })
}, 15000)

test.each([
  ['id', 'Cloud migration must preserve every native role ID'],
  ['name', 'Cloud migration must preserve the role definition'],
  ['prompt', 'Cloud migration must preserve the role definition'],
  ['device', 'Cloud migration must preserve the role definition'],
  ['missing-role', 'Cloud migration must preserve every native role ID'],
  ['extra-role', 'Cloud migration must preserve every native role ID'],
  ['task', 'Cloud migration must preserve native task identities'],
  ['issue', 'Cloud migration must preserve local Issue identities'],
  ['binding', 'Cloud migration must leave the instance unbound'],
  ['team', 'Each imported role must have a solo Team'],
  ['primary', /wrong-team/],
] as const)(
  'rejects migration that changes the %s contract',
  async (fault, message) => {
    await expect(migrateSavedTeam(fault)).rejects.toThrow(message)
  },
  15000
)
