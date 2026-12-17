import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ComponentProps } from 'react'
import { newStandInRole } from '@/api/personalStandIn'
import type { RuntimeWorkListResponse } from '@/types/api'
import type { RuntimeWorkLoadState } from '@/types/workbench'
import { collectRuntimeTaskReminderItems } from '@/features/workbench/runtimeTaskReminders'
import { AssistantHome } from './AssistantHome'
import { AssistantHomeToolbar } from './AssistantHomeToolbar'
import { AssistantComposer } from './AssistantComposer'
import { AssistantTeam } from './AssistantTeam'
import { AssistantTeamRelay } from './AssistantTeamRelay'
import {
  experienceHumanRequestFixture,
  experienceIssueFixture,
  experienceProjectFixture,
  experienceStandInFixture,
} from '../model/fixtures'
import type { ExperiencePrivateConversation } from '../model'
import type { AssistantHomePanel } from './types'
import type { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import type { useAssistantSources } from './useAssistantSources'

const mocks = vi.hoisted(() => ({
  workbench: {} as Record<string, unknown>,
  source: {} as ReturnType<typeof useAssistantSources>,
  attachments: {} as Record<string, unknown>,
  controls: {} as Record<string, unknown>,
  navigate: vi.fn(),
}))

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key === 'assistant.liveSummary'
        ? `${key}: ${values?.waiting}/${values?.running}`
        : key === 'teamRelay.statusSummary'
          ? `${key}: ${values?.members}`
          : key === 'standIn.workspace.workspace_changed'
            ? `${values?.before} → ${values?.after}`
            : key === 'standIn.workspace.workspace_set'
              ? `${values?.after}`
              : key === 'standIn.workspace.workspace_new_worktree_branch'
                ? `worktree(${values?.branch})`
                : key,
    i18n: { language: 'en' },
  }),
}))
vi.mock('@/features/workbench/useWorkbench', () => ({ useWorkbench: () => mocks.workbench }))
vi.mock('@/features/workbench/runtimeTaskReminders', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/workbench/runtimeTaskReminders')>()),
  useWorkbenchTaskReminders: () => mocks.workbench.runtimeTaskReminders,
}))
vi.mock('./useAssistantSources', () => ({ useAssistantSources: () => mocks.source }))
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => mocks.navigate(...args) }))
vi.mock('@/features/workbench/useWorkbenchAttachments', () => ({
  useWorkbenchAttachments: () => mocks.attachments,
}))
vi.mock('@/features/todo/useStandInConversationModel', () => ({
  useStandInConversationModel: () => mocks.controls,
}))
vi.mock('@/components/layout/BufferedChatInput', () => ({
  BufferedChatInput: (props: ComponentProps<typeof BufferedChatInput>) => (
    <>
      <textarea
        data-testid={props.inputTestId}
        value={props.value}
        disabled={props.disabled}
        onChange={event => {
          props.onDraftEdit?.(event.target.value)
          props.onChange(event.target.value)
        }}
      />
      <button
        data-testid={props.submitButtonTestId}
        disabled={props.disabled || props.submitDisabled}
        onClick={() => void props.onSubmit(props.value)}
      >
        Send
      </button>
      {props.error && <p role="alert">{props.error}</p>}
      {props.toolbarLeadingContext}
    </>
  ),
}))

const settings = experienceStandInFixture()
const conversation: ExperiencePrivateConversation = {
  key: 'private-identity',
  ownerUserId: 7,
  bindingIds: ['binding-one'],
  sourceNodeIds: ['node-one'],
  address: {
    deviceId: 'device-1',
    taskId: 'existing-private-task',
    runtime: 'codex',
    threadId: 'original-thread',
  },
  title: 'Original private discussion',
  linkedAt: '2026-11-01T00:00:00Z',
}

function setupWorkbench() {
  const draftStore = createScopedDraftStore()
  const api = {
    conversation: vi.fn().mockResolvedValue({ deviceId: 'device-1', taskId: 'new-private-task' }),
    personalSave: vi.fn().mockResolvedValue(settings),
    resolveProposal: vi.fn().mockResolvedValue(settings),
  }
  const createIssue = vi.fn()
  const projectChat = {
    draftStore,
    setInputForScope: vi.fn(draftStore.write),
    models: [],
    selectedModel: null,
    selectedModelOptions: {},
    selectedSkills: [],
    skills: [],
    trialTemplates: [],
  }
  const state = {
    user: { id: 7 },
    devices: [
      {
        id: 1,
        device_id: 'device-1',
        name: 'Local device',
        status: 'online',
        is_default: true,
        device_type: 'local',
        bind_shell: 'claudecode',
      },
    ],
    runtimeWork: { projects: [], chats: [], totalTasks: 0 } as RuntimeWorkListResponse | null,
    runtimeWorkLoad: { phase: 'ready', error: null } as RuntimeWorkLoadState,
  }
  const reminders = { items: collectRuntimeTaskReminderItems(state.runtimeWork) }
  const refreshWorkLists = vi.fn().mockResolvedValue(undefined)
  mocks.workbench = {
    state,
    services: { standInApi: api, sharedWorkspaceApi: { issues: { create: createIssue } } },
    projectChat,
    runtimeTaskReminders: reminders,
    openRuntimeTask: vi.fn(),
    refreshWorkLists,
  }
  mocks.attachments = {
    attachments: [],
    isAttachmentReadyToSend: true,
    errors: new Map(),
    uploadingFiles: new Map(),
    resetAttachments: vi.fn(),
  }
  mocks.controls = {
    models: [],
    selectedModel: null,
    selectedModelOptions: {},
    loading: false,
    unavailable: false,
  }
  mocks.source = {
    settings,
    ownerId: 7,
    userId: 7,
    deviceId: 'device-1',
    localDeviceId: 'device-1',
    scope: '[7,""]',
    proposals: [],
    proposalsReady: true,
    inboxReady: true,
    loading: false,
    error: null,
    inbox: { items: [], sourceErrors: [], error: null, refresh: vi.fn() },
    refresh: vi.fn(),
  }
  return { api, createIssue, projectChat, state, reminders, refreshWorkLists }
}

function runningCatalog(publicExecution = false): RuntimeWorkListResponse {
  return {
    projects: [],
    totalTasks: 1,
    chats: [
      {
        deviceId: 'device-1',
        workspacePath: '',
        available: true,
        tasks: [
          {
            taskId: 'native-running',
            title: 'Native running work',
            runtime: 'codex',
            workspacePath: '',
            status: 'running',
            running: true,
            runtimeHandle: {
              origin: {
                initiatedBy: 'stand_in',
                standInId: '@primary',
                userId: 7,
                deviceId: 'device-1',
                ...(publicExecution
                  ? {
                      type: 'issue_dispatch',
                      publicConversation: true,
                      cloudProjectId: 'real-project',
                      loopItemId: 'real-issue',
                      projectStore: 'local',
                    }
                  : {}),
              },
            },
          },
        ],
      },
    ],
  }
}

beforeEach(() => {
  localStorage.clear()
  setupWorkbench()
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AssistantHome', () => {
  it.each(['backend', 'local'] as const)(
    'uses the same authorized Issue decisions for all homepage counts in %s projects',
    store => {
      const project = experienceProjectFixture({ project_store: store })
      const source = {
        project,
        issues: [
          experienceIssueFixture({ human_requests: [experienceHumanRequestFixture()] }),
          experienceIssueFixture({
            id: 'EXP-2',
            assignee_user_id: 8,
            human_requests: [experienceHumanRequestFixture({ recipient_user_id: 8 })],
          }),
          experienceIssueFixture({
            id: 'EXP-3',
            can_view_detail: false,
            human_requests: [experienceHumanRequestFixture()],
          }),
        ],
      }
      render(<AssistantHome active projects={[source, source]} onOpenIssue={vi.fn()} />)
      expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent(
        /^1$/
      )
      expect(screen.getByText('assistant.liveSummary: 1/0')).toBeInTheDocument()
      expect(
        within(screen.getByTestId('collaboration-exp-team-relay')).getByRole('status')
      ).toHaveTextContent('teamRelay.memberStatusSummary')
      expect(
        within(screen.getByTestId('collaboration-exp-assistant-decisions')).getByRole('heading')
      ).toHaveTextContent('assistant.needsDecision1')
      expect(document.querySelectorAll('.assistant-decision-card')).toHaveLength(1)
      expect(screen.getByTestId('collaboration-exp-team-relay-node-@primary')).toHaveAttribute(
        'data-state',
        'idle'
      )
    }
  )

  it('counts a native waiting task once when its original Issue already supplies the decision', () => {
    const { state, reminders } = setupWorkbench()
    state.runtimeWork = runningCatalog(true)
    state.runtimeWork.chats[0].tasks[0].interactionStatus = 'awaitingUserReply'
    reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
    const project = experienceProjectFixture({ id: 'real-project', project_store: 'local' })
    const source = {
      project,
      issues: [
        experienceIssueFixture({
          id: 'real-issue',
          cloud_project_id: project.id,
          human_requests: [experienceHumanRequestFixture()],
        }),
      ],
    }
    const view = render(<AssistantHome active projects={[source]} onOpenIssue={vi.fn()} />)
    expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent(/^1$/)
    expect(document.querySelectorAll('.assistant-decision-card')).toHaveLength(1)
    expect(
      screen.queryByTestId(/collaboration-exp-assistant-pending-work-/)
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('collaboration-exp-team-relay-node-@primary')).toHaveAttribute(
      'data-state',
      'waiting'
    )
    view.rerender(<AssistantHome active projects={[]} />)
    expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent(/^1$/)
    expect(screen.getByText('assistant.liveSummary: 1/0')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(/collaboration-exp-assistant-pending-work-/))
    expect(mocks.workbench.openRuntimeTask).toHaveBeenCalledWith(reminders.items[0].address)
  })

  it('deduplicates owned proposals and uses the same ordered collection for cards and counts', () => {
    const proposal = {
      id: 'proposal-one',
      roleId: null,
      summary: 'Connect the release calendar',
      settings,
      status: 'pending' as const,
    }
    mocks.source.proposals = [
      proposal,
      proposal,
      { ...proposal, id: 'foreign', settings: { ...settings, userId: 8 } },
    ]
    render(
      <AssistantHome
        active
        projects={[
          {
            project: experienceProjectFixture(),
            issues: [experienceIssueFixture({ human_requests: [experienceHumanRequestFixture()] })],
          },
        ]}
        onOpenIssue={vi.fn()}
      />
    )
    expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent(/^2$/)
    expect(screen.getByText('assistant.liveSummary: 2/0')).toBeInTheDocument()
    expect(
      within(screen.getByTestId('collaboration-exp-assistant-decisions')).getByRole('heading')
    ).toHaveTextContent('assistant.needsDecision2')
    expect(
      [...document.querySelectorAll('.assistant-decision-card')].map(card => card.textContent)
    ).toEqual([
      expect.stringContaining('Connect the release calendar'),
      expect.stringContaining('Choose the scope'),
    ])
    expect(
      screen.queryByTestId('collaboration-exp-assistant-proposal-foreign')
    ).not.toBeInTheDocument()
  })

  it('opens recent discussions and team management only through the shared header actions', () => {
    const { api, createIssue } = setupWorkbench()
    const openConversation = vi.fn()
    function Surface() {
      const [panel, setPanel] = useState<AssistantHomePanel>(null)
      return (
        <>
          <AssistantHomeToolbar panel={panel} onPanelChange={setPanel} />
          <AssistantHome
            active
            panel={panel}
            onPanelChange={setPanel}
            conversations={[conversation]}
            onOpenConversation={openConversation}
          />
        </>
      )
    }
    render(<Surface />)
    expect(screen.queryByTestId('collaboration-exp-recent-discussions')).not.toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-exp-assistant-team')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-toolbar-recent'))
    fireEvent.click(screen.getByText('Original private discussion'))
    expect(openConversation).toHaveBeenCalledWith(conversation)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-toolbar-team'))
    expect(screen.queryByTestId('collaboration-exp-recent-discussions')).not.toBeInTheDocument()
    expect(screen.getByTestId('collaboration-exp-assistant-team')).toBeInTheDocument()
    expect(api.conversation).not.toHaveBeenCalled()
    expect(createIssue).not.toHaveBeenCalled()
  })
  it.each(['loading', 'error'] as const)(
    'does not infer an idle team from an initially %s native catalog and retries all sources',
    async phase => {
      const { state, reminders, refreshWorkLists, api, createIssue } = setupWorkbench()
      state.runtimeWork = null
      state.runtimeWorkLoad = {
        phase,
        error: phase === 'error' ? 'Native catalog unavailable' : null,
      }
      reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
      const openConversation = vi.fn()
      const content = (
        <>
          <AssistantHome
            active
            panel="recent"
            conversations={[conversation]}
            onOpenConversation={openConversation}
          />
          <AssistantTeamRelay active projects={[]} />
        </>
      )
      const view = render(content)
      const progress = within(screen.getByTestId('collaboration-exp-assistant-progress'))
      expect(progress.queryByText('assistant.noProgress')).toBeNull()
      if (phase === 'loading')
        expect(progress.getByRole('status')).toHaveTextContent('assistant.progressLoading')
      else expect(progress.queryByRole('status')).toBeNull()
      for (const node of screen.getAllByTestId('collaboration-exp-team-relay-node-@primary'))
        expect(node).toHaveAttribute('data-state', 'unknown')
      expect(screen.getByTestId('collaboration-exp-assistant-count-running')).toHaveTextContent('—')
      fireEvent.click(screen.getByText('Original private discussion'))
      expect(openConversation).toHaveBeenCalledWith(conversation)
      if (phase === 'error') {
        fireEvent.click(screen.getByTestId('collaboration-exp-assistant-retry'))
        fireEvent.click(screen.getByTestId('collaboration-exp-team-relay-retry'))
        expect(refreshWorkLists).toHaveBeenCalledTimes(2)
        expect(mocks.source.refresh).toHaveBeenCalledTimes(2)
        expect(mocks.source.inbox.refresh).toHaveBeenCalledTimes(2)
      }
      state.runtimeWork = runningCatalog()
      state.runtimeWorkLoad = { phase: 'ready', error: null }
      reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
      view.rerender(
        <>
          <AssistantHome
            active
            panel="recent"
            conversations={[conversation]}
            onOpenConversation={openConversation}
          />
          <AssistantTeamRelay active projects={[]} />
        </>
      )
      for (const node of screen.getAllByTestId('collaboration-exp-team-relay-node-@primary'))
        expect(node).toHaveAttribute('data-state', 'running')
      expect(screen.getByTestId('collaboration-exp-assistant-count-running')).toHaveTextContent('1')
      expect(api.conversation).not.toHaveBeenCalled()
      expect(createIssue).not.toHaveBeenCalled()
    }
  )

  it('declares successfully empty progress independently of pending proposals', () => {
    mocks.source.proposalsReady = false
    const view = render(<AssistantHome active />)
    expect(view.getByText('assistant.noProgress')).toBeInTheDocument()
    mocks.source.inboxReady = false
    view.rerender(<AssistantHome active />)
    expect(view.queryByText('assistant.noProgress')).toBeNull()
    expect(view.getByText('assistant.progressLoading')).toBeInTheDocument()
    mocks.source.inboxReady = true
    view.rerender(<AssistantHome active />)
    expect(view.getByText('assistant.noProgress')).toBeInTheDocument()
  })

  it('opens public Issue work through its original runtime address without a loaded Issue or discussion map', () => {
    const { state, reminders, api, createIssue } = setupWorkbench()
    state.runtimeWork = runningCatalog(true)
    reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
    const openConversation = vi.fn()
    render(
      <AssistantHome
        active
        projects={[]}
        conversations={[]}
        onOpenConversation={openConversation}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-current'))
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-work-native-running'))
    expect(mocks.workbench.openRuntimeTask).toHaveBeenNthCalledWith(1, reminders.items[0].address)
    expect(mocks.workbench.openRuntimeTask).toHaveBeenNthCalledWith(2, reminders.items[0].address)
    expect(openConversation).not.toHaveBeenCalled()
    expect(api.conversation).not.toHaveBeenCalled()
    expect(createIssue).not.toHaveBeenCalled()
  })

  it('shares real team states and work counts with the tasks relay without creating work', () => {
    const { api, createIssue } = setupWorkbench()
    mocks.source.settings = {
      ...settings,
      roles: [
        { ...newStandInRole('device-1', 'reviewer'), name: 'Reviewer', enabled: true },
        { ...newStandInRole('device-1', 'archivist'), name: 'Archivist', enabled: true },
      ],
    }
    mocks.source.inbox.items = [
      {
        id: 'waiting',
        taskId: 'waiting-task',
        roleId: '@primary',
        title: 'Choose release scope',
        status: 'pending',
        messageCount: 1,
        updatedAt: '2026-11-03T00:00:00Z',
        latestMessage: null,
        source: { id: 'source', name: 'Release group' } as never,
      },
      {
        id: 'running',
        taskId: 'running-task',
        roleId: 'reviewer',
        title: 'Review release changes',
        status: 'sending',
        messageCount: 1,
        updatedAt: '2026-11-03T00:00:00Z',
        latestMessage: null,
        source: { id: 'source', name: 'Release group' } as never,
      },
      {
        id: 'completed',
        taskId: 'completed-task',
        roleId: 'archivist',
        title: 'Archive previous release',
        status: 'sent',
        messageCount: 1,
        updatedAt: '2026-11-03T00:00:00Z',
        latestMessage: null,
        source: { id: 'source', name: 'Release group' } as never,
      },
    ]
    const openConversation = vi.fn()
    render(
      <>
        <AssistantHome active onOpenConversation={openConversation} />
        <AssistantTeamRelay active projects={[]} />
      </>
    )
    for (const relay of screen.getAllByTestId('collaboration-exp-team-relay')) {
      expect(
        within(relay).getByTestId('collaboration-exp-team-relay-node-@primary')
      ).toHaveAttribute('data-state', 'waiting')
      expect(
        within(relay).getByTestId('collaboration-exp-team-relay-node-reviewer')
      ).toHaveAttribute('data-state', 'running')
      expect(
        within(relay).getByTestId('collaboration-exp-team-relay-node-archivist')
      ).toHaveAttribute('data-state', 'idle')
      expect(
        within(relay).getByTestId('collaboration-exp-team-relay-node-archivist')
      ).toHaveAttribute('data-completed-count', '1')
    }
    expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent('1')
    expect(screen.getByTestId('collaboration-exp-assistant-count-running')).toHaveTextContent('1')
    expect(screen.getByTestId('collaboration-exp-assistant-count-completed')).toHaveTextContent('1')
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-current'))
    expect(openConversation).toHaveBeenCalledWith(
      expect.objectContaining({ address: { deviceId: 'device-1', taskId: 'running-task' } })
    )
    fireEvent.click(
      within(screen.getByTestId('collaboration-exp-connected-team-relay')).getByTestId(
        'collaboration-exp-team-relay-node-reviewer'
      )
    )
    expect(mocks.navigate).toHaveBeenCalledWith(expect.stringContaining('profileId=reviewer'))
    expect(api.conversation).not.toHaveBeenCalled()
    expect(api.personalSave).not.toHaveBeenCalled()
    expect(createIssue).not.toHaveBeenCalled()
  })

  it('does not turn unavailable assistant data into empty work counts', () => {
    mocks.source.settings = undefined
    mocks.source.error = 'Assistant unavailable'
    render(<AssistantHome active />)
    expect(screen.getByTestId('collaboration-exp-team-relay-unavailable')).toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-exp-assistant-snapshot')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('collaboration-exp-team-relay-node-@primary')
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('collaboration-exp-assistant-team-toggle')).toBeDisabled()
    expect(screen.getByTestId('collaboration-exp-assistant-retry')).toBeEnabled()
  })

  it('keeps team statuses unknown and counters unset until both work sources finish', () => {
    mocks.source.inboxReady = false
    mocks.source.proposalsReady = false
    const view = render(<AssistantHome active />)
    const node = screen.getByTestId('collaboration-exp-team-relay-node-@primary')
    expect(node).toHaveAttribute('data-state', 'unknown')
    expect(screen.getByTestId('collaboration-exp-assistant-count-waiting')).toHaveTextContent('—')
    mocks.source.inboxReady = true
    view.rerender(<AssistantHome active />)
    expect(node).toHaveAttribute('data-state', 'unknown')
    expect(screen.getByTestId('collaboration-exp-assistant-count-running')).toHaveTextContent('—')
    mocks.source.proposalsReady = true
    view.rerender(<AssistantHome active />)
    expect(screen.getByTestId('collaboration-exp-team-relay-node-@primary')).toBe(node)
    expect(node).toHaveAttribute('data-state', 'idle')
    expect(screen.getByTestId('collaboration-exp-assistant-count-running')).toHaveTextContent('0')
  })

  it('keeps unavailable tasks team configuration disabled instead of navigating with an empty device', () => {
    mocks.source.settings = undefined
    mocks.source.deviceId = undefined
    mocks.source.error = 'Assistant unavailable'
    render(<AssistantTeamRelay active projects={[]} />)
    expect(screen.getByTestId('collaboration-exp-team-relay-manage')).toBeDisabled()
    fireEvent.click(screen.getByTestId('collaboration-exp-team-relay-manage'))
    expect(mocks.navigate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('collaboration-exp-team-relay-retry'))
    expect(mocks.source.refresh).toHaveBeenCalled()
  })

  it('keeps a proven Issue discussion available when assistant settings fail to load', () => {
    const openConversation = vi.fn()
    const proven = {
      ...conversation,
      issueSource: { projectStore: 'backend' as const, projectId: 'project-1', issueId: 'EXP-1' },
    }
    mocks.source.settings = undefined
    mocks.source.error = 'Assistant settings unavailable'
    render(
      <AssistantHome
        active
        panel="recent"
        conversations={[proven]}
        onOpenConversation={openConversation}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Assistant settings unavailable')
    fireEvent.click(screen.getByText('Original private discussion'))
    expect(openConversation).toHaveBeenCalledWith(proven)
    expect(openConversation.mock.calls[0][0].address).toStrictEqual(conversation.address)
    expect(screen.queryByTestId('collaboration-exp-assistant-input')).not.toBeInTheDocument()
  })

  it('shows concrete existing decisions, recent private identity and running work', () => {
    const openIssue = vi.fn()
    const openConversation = vi.fn()
    mocks.source.proposals = [
      {
        id: 'proposal-one',
        roleId: null,
        summary: 'Connect the release calendar',
        settings,
        status: 'pending',
      },
    ]
    mocks.source.inbox.items = [
      {
        id: 'work-one',
        taskId: 'running-task',
        roleId: 'default',
        title: 'Prepare release summary',
        source: { id: 'source', name: 'Release group' } as never,
        status: 'sending',
        updatedAt: '2026-11-03T00:00:00Z',
        messageCount: 1,
        latestMessage: null,
        task: {
          taskId: 'running-task',
          title: 'Prepare release summary',
          runtime: 'codex',
          workspacePath: '',
          running: true,
          status: 'running',
          updatedAt: '2026-11-03T00:00:00Z',
        },
      },
    ]
    render(
      <AssistantHome
        active
        panel="recent"
        conversations={[conversation]}
        projects={[
          {
            project: experienceProjectFixture(),
            issues: [
              experienceIssueFixture({
                human_requests: [
                  experienceHumanRequestFixture({
                    id: 'other-user-request',
                    recipient_user_id: 8,
                    question: 'Someone else decides this',
                  }),
                  experienceHumanRequestFixture({ question: 'Choose the release scope' }),
                ],
              }),
            ],
          },
        ]}
        onOpenIssue={openIssue}
        onOpenConversation={openConversation}
      />
    )
    expect(screen.getByText('Connect the release calendar')).toBeInTheDocument()
    expect(screen.getByTestId('collaboration-exp-assistant-proposal-proposal-one')).toHaveAttribute(
      'data-state',
      'waiting'
    )
    expect(
      screen.getByTestId('collaboration-exp-assistant-proposal-proposal-one')
    ).toHaveTextContent('assistant.reviewProposal')
    fireEvent.click(screen.getByText('Choose the release scope'))
    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'project-1', store: 'backend' }),
      'EXP-1'
    )
    fireEvent.click(screen.getByText('Original private discussion'))
    expect(openConversation).toHaveBeenCalledWith(conversation)
    expect(openConversation.mock.calls[0][0].address).toStrictEqual(conversation.address)
    expect(
      within(screen.getByTestId('collaboration-exp-assistant-progress')).getByText(
        /assistant.status.running/
      )
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('collaboration-exp-assistant-work-running-task').querySelector('time')
    ).toHaveAttribute('datetime', '2026-11-03T00:00:00.000Z')
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
  })

  it('uses the same native work item recency for progress and omits unavailable timestamps', () => {
    const { state, reminders } = setupWorkbench()
    state.runtimeWork = runningCatalog()
    state.runtimeWork.chats![0].tasks[0].recencyAt = '2026-11-04T08:15:00Z'
    state.runtimeWork.chats![0].tasks[0].updatedAt = '2026-11-01T00:00:00Z'
    reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
    const view = render(<AssistantHome active />)
    const row = screen.getByTestId('collaboration-exp-assistant-work-native-running')
    expect(row.querySelector('time')).toHaveAttribute('datetime', '2026-11-04T08:15:00.000Z')
    expect(row.querySelector('time')).not.toBeEmptyDOMElement()
    state.runtimeWork.chats![0].tasks[0].recencyAt = null
    state.runtimeWork.chats![0].tasks[0].updatedAt = null
    reminders.items = collectRuntimeTaskReminderItems(state.runtimeWork)
    view.rerender(<AssistantHome active />)
    expect(
      screen.getByTestId('collaboration-exp-assistant-work-native-running').querySelector('time')
    ).toBeNull()
  })

  it('keeps an unsent draft across inactive view switches without creating a private task or shared Issue', () => {
    const { api, createIssue, projectChat } = setupWorkbench()
    const props = { active: true, settings, onCreated: vi.fn() }
    const view = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Unsent ordinary question' },
    })
    view.rerender(<AssistantComposer {...props} active={false} />)
    view.rerender(<AssistantComposer {...props} />)
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(
      'Unsent ordinary question'
    )
    expect(Object.values(projectChat.draftStore.exportInputs())).toContain(
      'Unsent ordinary question'
    )
    expect(api.conversation).not.toHaveBeenCalled()
    expect(createIssue).not.toHaveBeenCalled()
  })

  it('sends the first ordinary question through the existing private runtime API only', async () => {
    const { api, createIssue } = setupWorkbench()
    const onCreated = vi.fn()
    const props = { active: true, settings, onCreated }
    const view = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Why did the build fail?' },
    })
    view.rerender(<AssistantComposer {...props} />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(
        { deviceId: 'device-1', taskId: 'new-private-task' },
        'Why did the build fail?'
      )
    )
    expect(api.conversation).toHaveBeenCalledWith(
      7,
      'device-1',
      'Why did the build fail?',
      undefined,
      expect.objectContaining({ attachments: [], clientUserMessageId: expect.any(String) })
    )
    expect(createIssue).not.toHaveBeenCalled()
  })

  it('routes an active specialist while the primary is stopped and restores independent role drafts', async () => {
    const { api, createIssue } = setupWorkbench()
    const scopedSettings = {
      ...settings,
      roles: [{ ...newStandInRole('specialist-device', 'reviewer'), name: 'Reviewer' }],
    }
    const onCreated = vi.fn()
    api.conversation.mockResolvedValue({ deviceId: 'specialist-device', taskId: 'reviewer-task' })
    render(
      <AssistantComposer
        active
        settings={scopedSettings}
        stoppedRoles={new Map([['@primary', 'Start assistant']])}
        onCreated={onCreated}
      />
    )
    const changeRole = (name: string) => {
      fireEvent.click(screen.getByTestId('collaboration-exp-assistant-role-select'))
      fireEvent.click(screen.getByRole('option', { name }))
    }
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Primary private draft' },
    })
    expect(screen.getByTestId('collaboration-exp-assistant-send')).toBeDisabled()
    expect(api.conversation).not.toHaveBeenCalled()
    changeRole('Reviewer')
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('')
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Review this plan' },
    })
    changeRole('assistant.automatic')
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(
      'Primary private draft'
    )
    changeRole('Reviewer')
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('Review this plan')
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(
        { deviceId: 'specialist-device', taskId: 'reviewer-task' },
        'Review this plan'
      )
    )
    expect(api.conversation).toHaveBeenCalledWith(
      7,
      'specialist-device',
      'Review this plan',
      'reviewer',
      expect.objectContaining({ clientUserMessageId: expect.any(String) })
    )
    expect(createIssue).not.toHaveBeenCalled()
  })

  it('resets the selected role and hides its draft when the owner account changes', () => {
    const { api, state } = setupWorkbench()
    const scopedSettings = {
      ...settings,
      roles: [{ ...newStandInRole('specialist-device', 'reviewer'), name: 'Reviewer' }],
    }
    const view = render(<AssistantComposer active settings={scopedSettings} onCreated={vi.fn()} />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-role-select'))
    fireEvent.click(screen.getByRole('option', { name: 'Reviewer' }))
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'First account private draft' },
    })
    state.user.id = 8
    view.rerender(
      <AssistantComposer active settings={{ ...scopedSettings, userId: 8 }} onCreated={vi.fn()} />
    )
    expect(screen.getByTestId('collaboration-exp-assistant-role-select')).toHaveTextContent(
      'assistant.automatic'
    )
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('')
    expect(api.conversation).not.toHaveBeenCalled()
  })

  it('preserves the draft when the private runtime fails to send', async () => {
    const { api, projectChat } = setupWorkbench()
    api.conversation.mockRejectedValue(new Error('Device disconnected'))
    const props = { active: true, settings, onCreated: vi.fn() }
    const view = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Keep this draft' },
    })
    view.rerender(<AssistantComposer {...props} />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
    await waitFor(() => expect(screen.getByRole('alert')).not.toBeEmptyDOMElement())
    expect(Object.values(projectChat.draftStore.exportInputs())).toContain('Keep this draft')
    expect(props.onCreated).not.toHaveBeenCalled()
  })

  it.each(['A new unsent question', 'Original question'])(
    'preserves a newly edited draft across remount when an old send accepts: %s',
    async nextDraft => {
      const { api, projectChat } = setupWorkbench()
      let accept!: (address: { deviceId: string; taskId: string }) => void
      api.conversation.mockReturnValue(
        new Promise(resolve => {
          accept = resolve
        })
      )
      const props = { active: true, settings, onCreated: vi.fn() }
      const first = render(<AssistantComposer {...props} />)
      fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
        target: { value: 'Original question' },
      })
      fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
      expect(api.conversation).toHaveBeenCalledTimes(1)
      first.unmount()
      const second = render(<AssistantComposer {...props} />)
      fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
        target: { value: 'Intervening edit' },
      })
      fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
        target: { value: nextDraft },
      })
      await act(async () => accept({ deviceId: 'device-1', taskId: 'accepted-old-question' }))
      expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(nextDraft)
      expect(Object.values(projectChat.draftStore.exportInputs())).toContain(nextDraft)
      expect(props.onCreated).not.toHaveBeenCalled()
      second.unmount()
      setupWorkbench()
      render(<AssistantComposer {...props} />)
      expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(nextDraft)
    }
  )

  it('clears an unchanged restored draft when the original unmounted send accepts', async () => {
    const { api, projectChat } = setupWorkbench()
    let accept!: (address: { deviceId: string; taskId: string }) => void
    api.conversation.mockReturnValue(
      new Promise(resolve => {
        accept = resolve
      })
    )
    const props = { active: true, settings, onCreated: vi.fn() }
    const first = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Accepted original question' },
    })
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
    first.unmount()
    const second = render(<AssistantComposer {...props} />)
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(
      'Accepted original question'
    )
    await act(async () => accept({ deviceId: 'device-1', taskId: 'accepted-old-question' }))
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('')
    expect(Object.values(projectChat.draftStore.exportInputs())).not.toContain(
      'Accepted original question'
    )
    second.unmount()
    setupWorkbench()
    render(<AssistantComposer {...props} />)
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('')
  })

  it('does not restore accepted text when completion happens entirely between assistant mounts', async () => {
    const { api } = setupWorkbench()
    let accept!: (address: { deviceId: string; taskId: string }) => void
    api.conversation.mockReturnValue(
      new Promise(resolve => {
        accept = resolve
      })
    )
    const props = { active: true, settings, onCreated: vi.fn() }
    const first = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Already accepted while away' },
    })
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-send'))
    first.unmount()
    await act(async () => accept({ deviceId: 'device-1', taskId: 'accepted-while-away' }))
    render(<AssistantComposer {...props} />)
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue('')
    expect(props.onCreated).not.toHaveBeenCalled()
  })

  it('protects the default assistant and explains history retention before deleting a specialist', async () => {
    const role = { ...newStandInRole('device-1', 'reviewer'), name: 'Reviewer' }
    const onDelete = vi.fn().mockResolvedValue(true)
    render(
      <AssistantTeam
        settings={{ ...settings, roles: [role] }}
        projects={[]}
        onConfigure={vi.fn()}
        onDelete={onDelete}
      />
    )
    expect(
      within(screen.getByTestId('collaboration-exp-assistant-role-@primary')).queryByTestId(
        'collaboration-exp-assistant-delete-@primary'
      )
    ).not.toBeInTheDocument()
    expect(screen.getByText('assistant.defaultProtected')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-reviewer'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('assistant.deleteRoleDescription')
    expect(onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-confirm'))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(role))
  })

  it('registers the primary assistant with the selected project policy', async () => {
    const policy = { automatic: false, askBeforeAct: true }
    const onRegister = vi.fn().mockResolvedValue(true)
    render(
      <AssistantTeam
        settings={{
          ...settings,
          primary: {
            ...settings.primary!,
            collaboration: {
              enabled: true,
              allProjects: true,
              projects: [],
              excludedProjects: [],
              tags: [],
              policy: { automatic: true, askBeforeAct: false },
              projectPolicies: [{ id: 'project-1', store: 'cloud', policy }],
            },
          },
        }}
        projects={[{ project: experienceProjectFixture(), issues: [] }]}
        onConfigure={vi.fn()}
        onDelete={vi.fn()}
        onRegister={onRegister}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-register-@primary-project-1'))
    await waitFor(() =>
      expect(onRegister).toHaveBeenCalledWith(
        undefined,
        expect.any(String),
        { id: 'project-1', store: 'cloud' },
        policy
      )
    )
  })

  it('removes only the confirmed specialist settings and preserves the primary assistant', async () => {
    const { api } = setupWorkbench()
    const role = { ...newStandInRole('device-1', 'reviewer'), name: 'Reviewer' }
    mocks.source.settings = { ...settings, roles: [role] }
    render(<AssistantHome active />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-team-toggle'))
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-reviewer'))
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-confirm'))
    await waitFor(() =>
      expect(api.personalSave).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ primary: settings.primary, roles: [] }),
        'device-1'
      )
    )
    expect(api.conversation).not.toHaveBeenCalled()
    expect(mocks.source.refresh).toHaveBeenCalled()
  })

  it('keeps a specialist when project roster cleanup fails so deletion stays retryable', async () => {
    const { api } = setupWorkbench()
    const role = { ...newStandInRole('device-1', 'reviewer'), name: 'Reviewer' }
    mocks.source.settings = { ...settings, roles: [role] }
    const rosterSave = vi.fn().mockRejectedValue(new Error('roster offline'))
    ;(
      mocks.workbench.services as {
        sharedWorkspaceApi: { projects: Record<string, unknown> }
      }
    ).sharedWorkspaceApi.projects = {
      listAssistantRoster: vi.fn().mockResolvedValue([
        {
          id: 'roster-reviewer',
          projectId: 'first-shared-project',
          userId: 7,
          userName: 'Owner',
          roleId: 'reviewer',
          endpointRef: 'local_wework:7:reviewer',
          endpointKind: 'local_wework',
          displayName: 'Reviewer',
          enabled: true,
          capabilityTags: ['review'],
          autonomyPolicy: { automatic: true, askBeforeAct: false },
          availability: 'online',
          version: 1,
        },
      ]),
      saveAssistantRosterEntry: rosterSave,
    }
    render(
      <AssistantHome
        active
        projects={[
          {
            project: experienceProjectFixture({
              id: 'first-shared-project',
              project_store: 'backend',
            }),
            issues: [],
          },
        ]}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-team-toggle'))
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-reviewer'))
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-delete-confirm'))
    await waitFor(() => expect(rosterSave).toHaveBeenCalledOnce())
    expect(api.personalSave).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toHaveTextContent('assistant.deleteRoleDescription')
  })

  it('registers the role filter tags that dispatch uses for scoped Issue intake', async () => {
    setupWorkbench()
    const role = {
      ...newStandInRole('device-1', 'reviewer'),
      name: 'Reviewer',
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [{ id: 'first-shared-project', store: 'cloud' as const }],
        excludedProjects: [],
        tags: ['review'],
      },
    }
    mocks.source.settings = { ...settings, roles: [role] }
    const rosterSave = vi.fn().mockResolvedValue({})
    ;(
      mocks.workbench.services as {
        sharedWorkspaceApi: { projects: Record<string, unknown> }
      }
    ).sharedWorkspaceApi.projects = {
      listAssistantRoster: vi.fn().mockResolvedValue([]),
      saveAssistantRosterEntry: rosterSave,
    }
    render(
      <AssistantHome
        active
        projects={[
          {
            project: experienceProjectFixture({
              id: 'first-shared-project',
              project_store: 'backend',
            }),
            issues: [],
          },
        ]}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-team-toggle'))
    expect(
      screen.getByTestId('collaboration-exp-assistant-register-reviewer-first-shared-project')
    ).toHaveTextContent('create.registerInProject')
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-register-reviewer-first-shared-project')
    )
    await waitFor(() =>
      expect(rosterSave).toHaveBeenCalledWith(
        'first-shared-project',
        expect.objectContaining({ capabilityTags: ['review'] })
      )
    )
  })

  it('registers a cloud-device role with the matching endpoint identity', async () => {
    setupWorkbench()
    ;(mocks.workbench.state as Record<string, unknown>).devices = [
      {
        id: 1,
        device_id: 'cloud-1',
        name: 'Cloud assistant',
        status: 'online',
        is_default: false,
        device_type: 'cloud',
        bind_shell: 'claudecode',
      },
    ]
    const role = {
      ...newStandInRole('cloud-1', 'reviewer'),
      name: 'Reviewer',
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [{ id: 'first-shared-project', store: 'cloud' as const }],
        excludedProjects: [],
        tags: ['review'],
      },
    }
    mocks.source.settings = { ...settings, roles: [role] }
    const rosterSave = vi.fn().mockResolvedValue({})
    const stale = {
      id: 'stale-reviewer',
      projectId: 'first-shared-project',
      userId: 7,
      userName: 'Owner',
      roleId: 'reviewer',
      endpointRef: 'local_wework:7:reviewer',
      endpointKind: 'local_wework' as const,
      displayName: 'Reviewer',
      enabled: true,
      capabilityTags: ['review'],
      autonomyPolicy: { automatic: true, askBeforeAct: false },
      availability: 'online' as const,
      version: 3,
    }
    ;(
      mocks.workbench.services as {
        sharedWorkspaceApi: { projects: Record<string, unknown> }
      }
    ).sharedWorkspaceApi.projects = {
      listAssistantRoster: vi.fn().mockResolvedValue([stale]),
      saveAssistantRosterEntry: rosterSave,
    }
    render(
      <AssistantHome
        active
        projects={[
          {
            project: experienceProjectFixture({
              id: 'first-shared-project',
              project_store: 'backend',
            }),
            issues: [],
          },
        ]}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-team-toggle'))
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-register-reviewer-first-shared-project')
    )
    await waitFor(() => expect(rosterSave).toHaveBeenCalledTimes(2))
    expect(rosterSave.mock.calls[0][1]).toMatchObject({
      endpointRef: stale.endpointRef,
      enabled: false,
      version: stale.version,
    })
    expect(rosterSave.mock.calls[1][1]).toMatchObject({
      endpointRef: 'cloud_device:7:reviewer',
      availability: 'online',
    })
  })

  it('does not guess a project endpoint when the assistant device is unavailable', async () => {
    setupWorkbench()
    ;(mocks.workbench.state as Record<string, unknown>).devices = []
    const role = {
      ...newStandInRole('missing-device', 'reviewer'),
      name: 'Reviewer',
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [{ id: 'first-shared-project', store: 'cloud' as const }],
        excludedProjects: [],
        tags: ['review'],
      },
    }
    mocks.source.settings = { ...settings, roles: [role] }
    const rosterSave = vi.fn().mockResolvedValue({})
    ;(
      mocks.workbench.services as {
        sharedWorkspaceApi: { projects: Record<string, unknown> }
      }
    ).sharedWorkspaceApi.projects = {
      listAssistantRoster: vi.fn().mockResolvedValue([]),
      saveAssistantRosterEntry: rosterSave,
    }
    render(
      <AssistantHome
        active
        projects={[
          {
            project: experienceProjectFixture({
              id: 'first-shared-project',
              project_store: 'backend',
            }),
            issues: [],
          },
        ]}
      />
    )
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-team-toggle'))
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-register-reviewer-first-shared-project')
    )
    expect(screen.getByRole('alert')).toHaveTextContent('assistant.deviceUnavailable')
    expect(rosterSave).not.toHaveBeenCalled()
  })

  it('restores the ordinary-question draft after remounting without creating a conversation', () => {
    const { api } = setupWorkbench()
    const props = { active: true, settings, onCreated: vi.fn() }
    const view = render(<AssistantComposer {...props} />)
    fireEvent.change(screen.getByTestId('collaboration-exp-assistant-input'), {
      target: { value: 'Restore after restart' },
    })
    view.unmount()
    setupWorkbench()
    render(<AssistantComposer {...props} />)
    expect(screen.getByTestId('collaboration-exp-assistant-input')).toHaveValue(
      'Restore after restart'
    )
    expect(api.conversation).not.toHaveBeenCalled()
  })

  it('refuses a proposal that would pause the protected default assistant', async () => {
    const { api } = setupWorkbench()
    mocks.source.proposals = [
      {
        id: 'disable-primary',
        summary: 'Pause default assistant',
        status: 'pending',
        settings: { ...settings, primary: { ...settings.primary!, enabled: false } },
      },
    ]
    render(<AssistantHome active />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-proposal-disable-primary'))
    fireEvent.click(screen.getByTestId('stand-in-proposal-accept'))
    expect(screen.getByRole('alert')).toHaveTextContent('assistant.defaultProtected')
    expect(api.resolveProposal).not.toHaveBeenCalled()
  })

  it('resolves proposal workspace names per target device and shows before-to-after diff', async () => {
    const { state } = setupWorkbench()
    const remoteRole = {
      ...settings.roles[0],
      id: 'remote-dev',
      name: 'Remote Dev',
      executionDeviceId: 'device-remote',
      workspace: {
        projectKey: 'shared-key',
        executionMode: 'current_workspace' as const,
      },
    }
    const localRole = {
      ...settings.roles[0],
      id: 'local-dev',
      name: 'Local Dev',
      executionDeviceId: 'device-1',
      workspace: null,
    }
    const baseSettings = {
      ...settings,
      executionDeviceId: 'device-1',
      roles: [localRole, remoteRole],
    }
    const listRuntimeWork = vi.fn(async ({ deviceId }: { deviceId: string }) => ({
      projects:
        deviceId === 'device-remote'
          ? [
              {
                project: {
                  key: 'shared-key',
                  name: 'Remote Repo',
                  workspacePath: '/remote/repo',
                  roots: ['/remote/repo'],
                },
                deviceWorkspaces: [
                  {
                    id: 'ws-remote',
                    deviceId: 'device-remote',
                    workspacePath: '/remote/repo',
                    available: true,
                    workspaceKind: 'project',
                    workspaceSource: 'local',
                    tasks: [],
                  },
                ],
              },
            ]
          : [],
      chats: [],
      totalTasks: 0,
    }))
    state.runtimeWork = {
      projects: [
        {
          project: {
            key: 'shared-key',
            name: 'Local Repo',
            workspacePath: '/local/repo',
            roots: ['/local/repo'],
          },
          deviceWorkspaces: [
            {
              id: 'ws-local',
              deviceId: 'device-1',
              workspacePath: '/local/repo',
              available: true,
              workspaceKind: 'project',
              workspaceSource: 'local',
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    } as unknown as RuntimeWorkListResponse
    ;(mocks.workbench.services as Record<string, unknown>).runtimeWorkApi = { listRuntimeWork }
    mocks.source.settings = baseSettings
    mocks.source.proposals = [
      {
        id: 'workspace-multi-device',
        summary: 'Update assistant workspaces across devices',
        status: 'pending',
        settings: {
          ...baseSettings,
          roles: [
            {
              ...localRole,
              workspace: {
                projectKey: 'shared-key',
                executionMode: 'git_worktree',
                branch: 'develop',
              },
            },
            {
              ...remoteRole,
              workspace: {
                projectKey: 'shared-key',
                executionMode: 'git_worktree',
              },
            },
          ],
        },
      },
    ]
    render(<AssistantHome active />)
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-proposal-workspace-multi-device')
    )
    await waitFor(() => expect(listRuntimeWork).toHaveBeenCalledWith({ deviceId: 'device-remote' }))
    await waitFor(() => {
      const diffs = screen.getAllByTestId('stand-in-proposal-workspace')
      expect(diffs).toHaveLength(2)
      expect(diffs[0]).toHaveTextContent(
        'standIn.inherit_environment → Local Repo · worktree(develop)'
      )
      expect(diffs[1]).toHaveTextContent(
        'Remote Repo · standIn.current_workspace → Remote Repo · worktree(standIn.workspace.workspace_branch_head)'
      )
    })
    expect(listRuntimeWork).not.toHaveBeenCalledWith({ deviceId: 'device-1' })
    expect(screen.getByTestId('stand-in-proposal-workspace-scope')).toBeInTheDocument()
  })

  it('normalizes equivalent workspaces, resolves moved or unavailable projects, and detects device switches', async () => {
    const { state } = setupWorkbench()
    const untouchedNullRole = {
      ...settings.roles[0],
      id: 'untouched-default',
      name: 'Untouched Default',
      executionDeviceId: 'device-1',
      workspace: undefined,
    }
    const untouchedWorktreeRole = {
      ...settings.roles[0],
      id: 'untouched-worktree',
      name: 'Untouched Worktree',
      executionDeviceId: 'device-1',
      workspace: {
        projectKey: 'shared-key',
        executionMode: 'git_worktree' as const,
      },
    }
    const migratedDeviceRole = {
      ...settings.roles[0],
      id: 'moved-device',
      name: 'Moved Device',
      executionDeviceId: 'device-1',
      workspace: {
        projectKey: 'shared-key',
        executionMode: 'current_workspace' as const,
      },
    }
    const baseSettings = {
      ...settings,
      executionDeviceId: 'device-1',
      roles: [untouchedNullRole, untouchedWorktreeRole, migratedDeviceRole],
    }
    const listRuntimeWork = vi.fn(async ({ deviceId }: { deviceId: string }) => ({
      projects:
        deviceId === 'device-remote'
          ? [
              {
                project: {
                  key: 'shared-key',
                  name: 'Remote Twin Repo',
                  workspacePath: '/remote/twin',
                  roots: ['/remote/twin'],
                },
                deviceWorkspaces: [
                  {
                    id: 'ws-remote',
                    deviceId: 'device-remote',
                    workspacePath: '/remote/twin',
                    available: true,
                    workspaceKind: 'project',
                    workspaceSource: 'local',
                    tasks: [],
                  },
                ],
              },
            ]
          : [
              {
                project: {
                  key: 'shared-key',
                  name: 'Moved Local Repo',
                  workspacePath: '/local/moved',
                  roots: ['/local/moved'],
                },
                deviceWorkspaces: [
                  {
                    id: 'ws-local-missing',
                    deviceId: 'device-1',
                    workspacePath: '/local/moved',
                    available: false,
                    workspaceKind: 'project',
                    workspaceSource: 'local',
                    tasks: [],
                  },
                ],
              },
              {
                project: {
                  key: 'fresh-key',
                  name: 'Fresh Local Repo',
                  workspacePath: '/local/fresh',
                  roots: ['/local/fresh'],
                },
                deviceWorkspaces: [
                  {
                    id: 'ws-local-fresh',
                    deviceId: 'device-1',
                    workspacePath: '/local/fresh',
                    available: true,
                    workspaceKind: 'project',
                    workspaceSource: 'local',
                    tasks: [],
                  },
                ],
              },
            ],
      chats: [],
      totalTasks: 0,
    }))
    state.runtimeWork = {
      projects: [
        {
          project: {
            key: 'shared-key',
            name: 'Moved Local Repo',
            workspacePath: '/local/moved',
            roots: ['/local/moved'],
          },
          deviceWorkspaces: [
            {
              id: 'ws-local-missing',
              deviceId: 'device-1',
              workspacePath: '/local/moved',
              available: false,
              workspaceKind: 'project',
              workspaceSource: 'local',
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    } as unknown as RuntimeWorkListResponse
    ;(mocks.workbench.services as Record<string, unknown>).runtimeWorkApi = { listRuntimeWork }
    mocks.source.settings = baseSettings
    mocks.source.proposals = [
      {
        id: 'equivalent-noop',
        summary: 'Rename only with equivalent workspace fields',
        status: 'pending',
        settings: {
          ...baseSettings,
          roles: [
            { ...untouchedNullRole, name: 'Renamed Default', workspace: null },
            {
              ...untouchedWorktreeRole,
              workspace: {
                projectKey: 'shared-key',
                executionMode: 'git_worktree',
                branch: null,
              },
            },
            migratedDeviceRole,
          ],
        },
      },
      {
        id: 'device-switch-and-fresh-key',
        summary: 'Move device and point default assistant at newly registered project',
        status: 'pending',
        settings: {
          ...baseSettings,
          primary: {
            ...baseSettings.primary!,
            workspace: {
              projectKey: 'fresh-key',
              executionMode: 'current_workspace',
            },
          },
          roles: [
            untouchedNullRole,
            untouchedWorktreeRole,
            {
              ...migratedDeviceRole,
              executionDeviceId: 'device-remote',
            },
          ],
        },
      },
    ]
    render(<AssistantHome active />)
    fireEvent.click(screen.getByTestId('collaboration-exp-assistant-proposal-equivalent-noop'))
    expect(screen.queryByTestId('stand-in-proposal-workspace')).not.toBeInTheDocument()
    expect(screen.queryByTestId('stand-in-proposal-workspace-scope')).not.toBeInTheDocument()
    expect(listRuntimeWork).not.toHaveBeenCalled()

    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-proposal-device-switch-and-fresh-key')
    )
    await waitFor(() => {
      expect(listRuntimeWork).toHaveBeenCalledWith({ deviceId: 'device-1' })
      expect(listRuntimeWork).toHaveBeenCalledWith({ deviceId: 'device-remote' })
    })
    await waitFor(() => {
      const diffs = screen.getAllByTestId('stand-in-proposal-workspace')
      expect(diffs).toHaveLength(2)
      expect(diffs[0]).toHaveTextContent(
        'Moved Local Repo · standIn.current_workspace → Remote Twin Repo · standIn.current_workspace'
      )
      expect(diffs[1]).toHaveTextContent(
        'standIn.inherit_environment → Fresh Local Repo · standIn.current_workspace'
      )
    })
    expect(screen.getByTestId('stand-in-proposal-workspace-scope')).toBeInTheDocument()
  })

  it('disambiguates identical project names across devices and refreshes lookups when switching proposals', async () => {
    const { state } = setupWorkbench()
    state.devices = [
      { device_id: 'device-1', name: 'MacBook Pro' },
      { device_id: 'device-remote', name: 'Linux Server' },
    ] as unknown as typeof state.devices
    const role = {
      ...settings.roles[0],
      id: 'same-name-role',
      name: 'Same Name Role',
      executionDeviceId: 'device-1',
      workspace: {
        projectKey: 'same-key',
        executionMode: 'current_workspace' as const,
      },
    }
    const baseSettings = {
      ...settings,
      executionDeviceId: 'device-1',
      roles: [role],
    }
    let remoteCallCount = 0
    const listRuntimeWork = vi.fn(async ({ deviceId }: { deviceId: string }) => {
      if (deviceId === 'device-remote') {
        remoteCallCount += 1
        return {
          projects: [
            {
              project: {
                key: 'same-key',
                name: 'Wegent',
                workspacePath: '/srv/wegent',
                roots: ['/srv/wegent'],
              },
              deviceWorkspaces: [
                {
                  id: 'ws-remote-1',
                  deviceId: 'device-remote',
                  deviceName: 'Local Executor',
                  workspacePath: '/srv/wegent',
                  available: true,
                  workspaceKind: 'project',
                  workspaceSource: 'local',
                  tasks: [],
                },
              ],
            },
            ...(remoteCallCount >= 2
              ? [
                  {
                    project: {
                      key: 'brand-new-remote',
                      name: 'Remote Newly Added',
                      workspacePath: '/srv/new',
                      roots: ['/srv/new'],
                    },
                    deviceWorkspaces: [
                      {
                        id: 'ws-remote-2',
                        deviceId: 'device-remote',
                        workspacePath: '/srv/new',
                        available: true,
                        workspaceKind: 'project',
                        workspaceSource: 'local',
                        tasks: [],
                      },
                    ],
                  },
                ]
              : []),
          ],
          chats: [],
          totalTasks: 0,
        }
      }
      return {
        projects: [
          {
            project: {
              key: 'same-key',
              name: 'Fetched Newer Local Name',
              workspacePath: '/mac/wegent',
              roots: ['/mac/wegent'],
            },
            deviceWorkspaces: [
              {
                id: 'ws-local-stale',
                deviceId: 'device-1',
                workspacePath: '/mac/wegent',
                available: true,
                workspaceKind: 'project',
                workspaceSource: 'local',
                tasks: [],
              },
            ],
          },
          {
            project: {
              key: 'local-new',
              name: 'Local Fresh',
              workspacePath: '/mac/fresh',
              roots: ['/mac/fresh'],
            },
            deviceWorkspaces: [
              {
                id: 'ws-local-fresh',
                deviceId: 'device-1',
                workspacePath: '/mac/fresh',
                available: true,
                workspaceKind: 'project',
                workspaceSource: 'local',
                tasks: [],
              },
            ],
          },
        ],
        chats: [],
        totalTasks: 0,
      }
    })
    state.runtimeWork = {
      projects: [
        {
          project: {
            key: 'same-key',
            name: 'Wegent',
            workspacePath: '/mac/wegent',
            roots: ['/mac/wegent'],
          },
          deviceWorkspaces: [
            {
              id: 'ws-local',
              deviceId: 'device-1',
              deviceName: 'Local Executor',
              workspacePath: '/mac/wegent',
              available: true,
              workspaceKind: 'project',
              workspaceSource: 'local',
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    } as unknown as RuntimeWorkListResponse
    ;(mocks.workbench.services as Record<string, unknown>).runtimeWorkApi = { listRuntimeWork }
    mocks.source.settings = baseSettings
    mocks.source.proposals = [
      {
        id: 'same-name-cross-device',
        summary: 'Switch to same-named project on remote device with worktree mode',
        status: 'pending',
        settings: {
          ...baseSettings,
          roles: [
            {
              ...role,
              executionDeviceId: 'device-remote',
              workspace: {
                projectKey: 'same-key',
                executionMode: 'git_worktree',
                branch: 'develop',
              },
            },
          ],
        },
      },
      {
        id: 'second-proposal-same-remote-device',
        summary: 'Switch to newly created project on remote device and fresh local project',
        status: 'pending',
        settings: {
          ...baseSettings,
          primary: {
            ...baseSettings.primary!,
            workspace: {
              projectKey: 'local-new',
              executionMode: 'current_workspace',
            },
          },
          roles: [
            {
              ...role,
              executionDeviceId: 'device-remote',
              workspace: {
                projectKey: 'brand-new-remote',
                executionMode: 'current_workspace',
              },
            },
          ],
        },
      },
    ]
    const { rerender } = render(<AssistantHome active />)
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-proposal-same-name-cross-device')
    )
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-proposal-workspace')).toHaveTextContent(
        'Wegent (MacBook Pro) · standIn.current_workspace → Wegent (Linux Server) · worktree(develop)'
      )
    )

    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-proposal-second-proposal-same-remote-device')
    )
    await waitFor(() => expect(remoteCallCount).toBe(2))
    await waitFor(() => {
      const diffs = screen.getAllByTestId('stand-in-proposal-workspace')
      expect(diffs).toHaveLength(2)
      // Fetched response ran after initialRuntimeWork, so its fresher name wins initially.
      expect(diffs[0]).toHaveTextContent(
        'Fetched Newer Local Name · standIn.current_workspace → Remote Newly Added · standIn.current_workspace'
      )
      expect(diffs[1]).toHaveTextContent(
        'standIn.inherit_environment → Local Fresh · standIn.current_workspace'
      )
    })

    // Later live runtimeWork update must win over the older fetched snapshot without losing missing keys.
    state.runtimeWork = {
      projects: [
        {
          project: {
            key: 'same-key',
            name: 'Live Renamed Local',
            workspacePath: '/mac/wegent',
            roots: ['/mac/wegent'],
          },
          deviceWorkspaces: [
            {
              id: 'ws-local',
              deviceId: 'device-1',
              deviceName: 'Local Executor',
              workspacePath: '/mac/wegent',
              available: true,
              workspaceKind: 'project',
              workspaceSource: 'local',
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    } as unknown as RuntimeWorkListResponse
    rerender(<AssistantHome active />)
    await waitFor(() => {
      const diffs = screen.getAllByTestId('stand-in-proposal-workspace')
      expect(diffs[0]).toHaveTextContent(
        'Live Renamed Local · standIn.current_workspace → Remote Newly Added · standIn.current_workspace'
      )
      expect(diffs[1]).toHaveTextContent(
        'standIn.inherit_environment → Local Fresh · standIn.current_workspace'
      )
    })
  })

  it('publishes settled device projects independently and retries failed device lookups in place', async () => {
    setupWorkbench()
    const roleA = {
      ...settings.roles[0],
      id: 'role-a',
      name: 'Role A',
      executionDeviceId: 'device-a',
      workspace: null,
    }
    const roleB = {
      ...settings.roles[0],
      id: 'role-b',
      name: 'Role B',
      executionDeviceId: 'device-b',
      workspace: null,
    }
    const baseSettings = {
      ...settings,
      executionDeviceId: 'device-1',
      roles: [roleA, roleB],
    }
    let rejectDeviceB!: (reason: Error) => void
    let resolveDeviceBRetry!: (value: RuntimeWorkListResponse) => void
    let deviceBAttempts = 0
    const listRuntimeWork = vi.fn(async ({ deviceId }: { deviceId: string }) => {
      if (deviceId === 'device-a') {
        return {
          projects: [
            {
              project: {
                key: 'proj-a',
                name: 'Fast Device Repo',
                workspacePath: '/a/repo',
                roots: ['/a/repo'],
              },
              deviceWorkspaces: [
                {
                  id: 'ws-a',
                  deviceId: 'device-a',
                  workspacePath: '/a/repo',
                  available: true,
                  workspaceKind: 'project',
                  workspaceSource: 'local',
                  tasks: [],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 0,
        }
      }
      deviceBAttempts += 1
      if (deviceBAttempts === 1) {
        return await new Promise<RuntimeWorkListResponse>((_resolve, reject) => {
          rejectDeviceB = reject
        })
      }
      return await new Promise<RuntimeWorkListResponse>(resolve => {
        resolveDeviceBRetry = resolve
      })
    })
    ;(mocks.workbench.services as Record<string, unknown>).runtimeWorkApi = { listRuntimeWork }
    mocks.source.settings = baseSettings
    mocks.source.proposals = [
      {
        id: 'progressive-and-retry',
        summary: 'Update workspaces across two remote devices',
        status: 'pending',
        settings: {
          ...baseSettings,
          roles: [
            {
              ...roleA,
              workspace: { projectKey: 'proj-a', executionMode: 'current_workspace' },
            },
            {
              ...roleB,
              workspace: { projectKey: 'proj-b', executionMode: 'current_workspace' },
            },
          ],
        },
      },
    ]
    render(<AssistantHome active />)
    fireEvent.click(
      screen.getByTestId('collaboration-exp-assistant-proposal-progressive-and-retry')
    )

    // Device A settles and renders immediately while device B is still pending.
    await waitFor(() => {
      const diffs = screen.getAllByTestId('stand-in-proposal-workspace')
      expect(diffs[0]).toHaveTextContent(
        'standIn.inherit_environment → Fast Device Repo · standIn.current_workspace'
      )
      expect(diffs[1]).toHaveTextContent(
        'standIn.inherit_environment → proj-b · standIn.current_workspace'
      )
    })

    // Device B fails: error + retry button appear while device A stays resolved.
    rejectDeviceB(new Error('offline'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-proposal-workspace-error')).toBeInTheDocument()
    )
    expect(screen.getAllByTestId('stand-in-proposal-workspace')[0]).toHaveTextContent(
      'Fast Device Repo'
    )

    // Retry keeps the recovery button mounted and disabled while in flight, then resolves in place.
    const retryButton = screen.getByTestId('stand-in-proposal-workspace-retry')
    fireEvent.click(retryButton)
    await waitFor(() => {
      expect(screen.getByTestId('stand-in-proposal-workspace-retry')).toBeDisabled()
    })
    fireEvent.click(screen.getByTestId('stand-in-proposal-workspace-retry'))
    resolveDeviceBRetry({
      projects: [
        {
          project: {
            key: 'proj-b',
            name: 'Recovered Device Repo',
            workspacePath: '/b/repo',
            roots: ['/b/repo'],
          },
          deviceWorkspaces: [
            {
              id: 'ws-b',
              deviceId: 'device-b',
              workspacePath: '/b/repo',
              available: true,
              workspaceKind: 'project',
              workspaceSource: 'local',
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    await waitFor(() => {
      expect(screen.getAllByTestId('stand-in-proposal-workspace')[1]).toHaveTextContent(
        'standIn.inherit_environment → Recovered Device Repo · standIn.current_workspace'
      )
    })
    expect(screen.queryByTestId('stand-in-proposal-workspace-error')).not.toBeInTheDocument()
    expect(listRuntimeWork.mock.calls.filter(([arg]) => arg.deviceId === 'device-a')).toHaveLength(
      1
    )
    expect(listRuntimeWork.mock.calls.filter(([arg]) => arg.deviceId === 'device-b')).toHaveLength(
      2
    )
  })
})
