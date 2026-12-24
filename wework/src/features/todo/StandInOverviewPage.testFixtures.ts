import {
  newStandInRole,
  STAND_IN_DINGTALK_PROVIDER,
  type PersonalStandInSettings,
  type StandInRole,
} from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { CollaborationProject, SharedWorkspaceApi } from '@wegent/collaboration'
import { collectRuntimeTaskReminderItems } from '@/features/workbench/runtimeTaskReminders'
import { vi } from 'vitest'

export function standInOverviewFixture(
  roles: StandInRole[] = [newStandInRole('device', 'default')]
) {
  let settings: PersonalStandInSettings = {
    userId: 7,
    executionDeviceId: 'device',
    version: 0,
    roles,
  }
  const personalAgents = vi.fn(async () => [])
  const personalSave = vi.fn(async (_user, value: PersonalStandInSettings) => {
    settings = value
    return settings
  })
  const props = {
    userId: 7,
    api: {} as SharedWorkspaceApi,
    devices: [],
    projects: [
      { id: '12', name: 'Example project', project_store: 'backend' },
    ] as CollaborationProject[],
    services: {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'device' }),
      modelApi: { listModels: async () => ({ data: [] }) },
      standInApi: {
        onboarding: vi.fn(async () => ({ state: { version: 1, completed: true } })),
        connectionProviders: vi.fn(async () => ({ items: [] })),
        catalog: async () => ({ models: [] }),
        personalGet: vi.fn(async () => settings),
        memories: vi.fn(async () => []),
        inbox: vi.fn(async () => ({ items: [], sourceErrors: [] })),
        proposal: vi.fn(async () => null),
        processingStatus: vi.fn(async () => ({ pendingCount: 0, running: false, actions: [] })),
        personalSave,
        personalAgents,
      },
    } as unknown as WorkbenchServices,
  }
  return { props, personalAgents, personalSave }
}

export function standInReportFixture() {
  const { props } = standInOverviewFixture()
  const today = new Date().setHours(0, 0, 0, 0)
  const last = [
    today,
    today,
    0,
    'delegated',
    { name: '代码审查专员', deviceId: 'device', taskId: 'review' },
  ]
  const reportRuns = vi.fn(async () => ({
    report: { issue: [[today - 5000, today - 1000, 0, 'done'], last] },
  }))
  const services = {
    ...props.services,
    standInApi: {
      ...props.services.standInApi!,
      reportRuns,
      inbox: async () => ({
        sourceErrors: [],
        items: [
          {
            id: 'message',
            taskId: 'ding',
            roleId: '@primary',
            title: 'Review a message',
            messageCount: 1,
            latestMessage: null,
            updatedAt: new Date(today).toISOString(),
            status: 'pending' as const,
            source: {
              providerId: STAND_IN_DINGTALK_PROVIDER,
              id: 'channel',
              kind: 'group',
              name: 'Team chat',
              profile: 'work',
              policy: { automatic: true, askBeforeAct: false },
            },
          },
        ],
      }),
      readTask: async () => ({ success: true }),
    },
  }
  const items = collectRuntimeTaskReminderItems({
    projects: [],
    totalTasks: 2,
    chats: [
      {
        deviceId: 'device',
        available: true,
        workspacePath: '',
        tasks: [
          {
            taskId: 'awaiting',
            runtime: 'codex',
            workspacePath: '',
            title: 'Needs source details',
            status: 'done',
            completedAt: today - 3000,
            updatedAt: today - 3000,
            runtimeHandle: {
              origin: {
                type: 'issue_dispatch',
                initiatedBy: 'stand_in',
                standInId: '@primary',
                userId: 7,
                projectStore: 'cloud',
                cloudProjectId: '12',
                loopItemId: '2',
              },
              standInLastRun: [today - 6000, today - 3000, 0, 'waiting_person', { name: 'sifang' }],
            },
          },
          {
            taskId: 'issue',
            runtime: 'codex',
            workspacePath: '',
            title: 'Report task',
            status: 'done',
            completedAt: today,
            updatedAt: today,
            runtimeHandle: {
              origin: {
                type: 'issue_dispatch',
                initiatedBy: 'stand_in',
                standInId: '@primary',
                userId: 7,
                projectStore: 'cloud',
                cloudProjectId: '12',
                loopItemId: '1',
              },
              standInPreviousAt: today - 1000,
              standInLastRun: last,
            },
          },
        ],
      },
    ],
  })
  return { props, reportRuns, services, items }
}
