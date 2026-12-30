import { act, render, waitFor } from '@testing-library/react'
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
function renderRoleConversation(
  remembered: string | null,
  deviceModels: Array<string | ReturnType<typeof nativeModel>>,
  shellType = 'Codex'
) {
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
          roleId="tester"
          settings={{}}
          shellType={shellType}
        />
      </RuntimeTaskLifecycleProvider>
    </WorkbenchContext.Provider>
  )
  return { conversation, catalog }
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

it('keeps a remembered model usable when it is available on the assistant device', async () => {
  renderRoleConversation('gpt-remembered', ['gpt-remembered', 'gpt-other'])

  await waitFor(() => {
    const controls = panelProps().modelControls
    expect(controls?.selectedModel?.modelId ?? controls?.selectedModel?.name).toBe('gpt-remembered')
    expect(controls).toMatchObject({ loading: false, unavailable: false })
  })
})

it('explains a missing remembered model and keeps the model selector available', async () => {
  renderRoleConversation('gpt-removed', ['gpt-other'])

  await waitFor(() =>
    expect(panelProps().modelControls).toMatchObject({
      unavailable: true,
      error: '所选模型不可用，请检查模型连接或重新选择模型。',
    })
  )
  expect(panelProps().showModelSelector).toBe(true)
})

it.each([
  ['Codex', 'gpt-own'],
  ['ClaudeCode', 'claude-own'],
])('offers and sends only models of the %s tool that runs the role', async (shell, own) => {
  const { conversation, catalog } = renderRoleConversation(
    null,
    [
      nativeModel('gpt-own'),
      nativeModel('claude-own', 'claude_code', 'anthropic'),
      nativeModel('gemini-other', 'acp', 'antigravity'),
    ],
    shell
  )
  await waitFor(() =>
    expect(panelProps().modelControls?.models.map(model => model.modelId)).toEqual([own])
  )
  expect(new Set(catalog.mock.calls.map(([deviceId]) => deviceId))).toEqual(new Set(['local']))

  act(() => panelProps().modelControls!.setSelectedModel(panelProps().modelControls!.models[0]))
  await sendFirstMessage()

  expect((conversation.mock.calls[0] as unknown[])[4]).toMatchObject({
    runnerModel: { model_id: own },
  })
})

it('leaves an untouched first message to the executor default', async () => {
  const { conversation } = renderRoleConversation(null, [])
  await waitFor(() => expect(panelProps().modelControls?.models).toEqual([]))
  expect(panelProps().modelControls).toMatchObject({ loading: false, unavailable: false })

  await sendFirstMessage()

  expect(conversation).toHaveBeenCalledOnce()
  const options = (conversation.mock.calls[0] as unknown[])[4]
  expect(options).not.toHaveProperty('modelId')
  expect(options).not.toHaveProperty('runnerModel')
})
