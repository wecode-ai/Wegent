import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import type { StandInExecutorApi } from '@/api/standIn'
import type { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeTaskSummary } from '@/types/api'
import { StandInConversation } from './StandInConversation'

type PanelProps = ComponentProps<typeof TemporaryChatPanel>
const panel = vi.hoisted(() => ({ props: null as unknown }))
vi.mock('@/components/layout/workspace-panels/TemporaryChatPanel', () => ({
  TemporaryChatPanel: (props: unknown) => {
    panel.props = props
    return null
  },
}))
const panelProps = () => panel.props as PanelProps

const nativeModel = (modelId: string, runtime = 'codex', provider = 'openai') => ({
  runtime,
  provider,
  model_id: modelId,
  display_name: modelId,
})

/** The main workspace shows a task of another device, whose catalog has other models. */
function renderConversation(
  remembered: string | null,
  deviceModels: Array<string | ReturnType<typeof nativeModel>>,
  runtime?: 'codex' | 'claude_code',
  target: Pick<ComponentProps<typeof StandInConversation>, 'roleId' | 'scope'> = {
    roleId: 'tester',
  }
) {
  const configure = vi.fn()
  const conversation = vi.fn(async () => ({ deviceId: 'local', taskId: 'role-chat' }))
  const task = remembered
    ? ({
        taskId: 'role-chat',
        runtime: 'codex',
        workspacePath: '/work',
        threadId: 'thread',
        modelSelection: { modelName: remembered, modelType: 'runtime', options: {} },
      } as unknown as RuntimeTaskSummary)
    : null
  const catalog = vi.fn(async (deviceId: string) => ({
    models: (deviceId === 'local' ? deviceModels : ['gpt-workspace-device']).map(model =>
      typeof model === 'string' ? nativeModel(model) : model
    ),
    runtimes: ['codex', 'claude_code'],
  }))
  const api = {
    readTask: async () => ({ task, conversationTaskId: 'role-chat' }),
    remoteRoleBranches: async () => ({ items: [] }),
    catalog,
    conversation,
  } as unknown as StandInExecutorApi
  const services = {
    standInApi: api,
    modelApi: { listModels: async () => ({ data: [] }) },
  } as unknown as WorkbenchServices
  const workspace = {
    state: { devices: [], currentRuntimeTask: { deviceId: 'peer', taskId: 'main-task' } },
    services,
  } as unknown as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={workspace}>
      <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
        <StandInConversation
          api={api}
          services={services}
          userId={7}
          deviceId="local"
          {...target}
          settings={{
            model: runtime
              ? {
                  runtime,
                  provider: runtime === 'codex' ? 'openai' : 'anthropic',
                  model_id: runtime === 'codex' ? 'gpt-own' : 'claude-own',
                }
              : undefined,
          }}
          onConfigureModel={configure}
        />
      </RuntimeTaskLifecycleProvider>
    </WorkbenchContext.Provider>
  )
  return { conversation, catalog, configure }
}

const sendFirstMessage = () =>
  act(async () => {
    await panelProps().createTask!('hello', {
      optimisticUserMessage: { id: 'message', role: 'user', content: 'hello' },
      onRuntimeTaskOptimisticOpen: vi.fn(),
      onError: vi.fn(),
      attachments: [],
      executionModel: { modelId: 'catalog-default' },
    } as unknown as Parameters<NonNullable<PanelProps['createTask']>>[1])
  })

beforeEach(() => {
  panel.props = null
})

const targets = [
  {},
  { roleId: 'tester' },
  { roleId: 'tester', scope: 'team:test' },
  { scope: 'collaboration' },
  { scope: 'shared:2:assistant:test' },
] as const

it.each(targets)('requires a saved profile even with a remembered model for %j', async target => {
  const { configure } = renderConversation('gpt-remembered', ['gpt-remembered'], undefined, target)
  await waitFor(() => expect(panelProps().initialAddress).toBeTruthy())
  expect(panelProps().showModelSelector).toBe(false)
  expect(panelProps().modelControls).toMatchObject({ unavailable: true, selectedModel: null })
  render(<>{panelProps().composerHeader}</>)
  fireEvent.click(screen.getByTestId('stand-in-conversation-configure-model'))
  expect(configure).toHaveBeenCalledOnce()
})

it.each(targets)('leaves the saved profile in control of the first send for %j', async target => {
  const { conversation } = renderConversation(null, ['gpt-own'], 'codex', target)
  await waitFor(() =>
    expect(panelProps().modelControls).toMatchObject({ loading: false, unavailable: false })
  )
  expect(panelProps().showModelSelector).toBe(false)
  await sendFirstMessage()
  expect(conversation).toHaveBeenCalledOnce()
  const options = (conversation.mock.calls[0] as unknown[])[4]
  expect(options).not.toHaveProperty('modelId')
  expect(options).not.toHaveProperty('runnerModel')
})

it('keeps recovery available for a removed profile model', async () => {
  renderConversation(null, ['gpt-other'], 'codex')
  await waitFor(() =>
    expect(panelProps().modelControls).toMatchObject({ loading: false, unavailable: true })
  )
  render(<>{panelProps().composerHeader}</>)
  expect(screen.getByTestId('stand-in-conversation-model-retry')).toBeTruthy()
})

it.each([
  ['codex', 'gpt-own'],
  ['claude_code', 'claude-own'],
] as const)(
  'uses the saved %s model on the assistant device without a composer override',
  async (runtime, own) => {
    const { catalog } = renderConversation(
      null,
      [
        nativeModel('gpt-own'),
        nativeModel('claude-own', 'claude_code', 'anthropic'),
        nativeModel('gemini-other', 'acp', 'antigravity'),
      ],
      runtime
    )
    await waitFor(() =>
      expect(panelProps().modelControls).toMatchObject({ loading: false, unavailable: false })
    )
    const controls = panelProps().modelControls!
    expect(controls.models.map(model => model.modelId)).toEqual([own])
    expect(controls.selectedModel?.modelId).toBe(own)
    expect(panelProps().showModelSelector).toBe(false)
    expect(new Set(catalog.mock.calls.map(([deviceId]) => deviceId))).toEqual(new Set(['local']))
  }
)

it('allows a reopened shared Codex chat to switch to the saved Claude profile', async () => {
  renderConversation(
    'gpt-own',
    [nativeModel('gpt-own'), nativeModel('claude-own', 'claude_code', 'anthropic')],
    'claude_code',
    { scope: 'shared:2:assistant:test' }
  )
  await waitFor(() => {
    expect(panelProps().initialAddress).toBeTruthy()
    expect(panelProps().modelControls?.selectedModel?.modelId).toBe('claude-own')
  })
  expect(panelProps().allowExecutionToolSwitch).toBe(true)
})
