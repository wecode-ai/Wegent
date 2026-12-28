import {
  ComposerMessageSequenceEditor,
  type ComposerMessageStep,
  type SequenceStepEditors,
} from '@/components/chat/composer/ComposerMessageSequenceEditor'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  reorderLocalQueuedMessages,
  type QueuedWorkbenchMessage,
} from '@wegent/chat-core/conversation-queue'
import type { QuickPhraseGroup, QuickPhraseMode } from '@wegent/chat-core/composer-quick-phrases'
import type { RuntimeGoal } from '@/types/api'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import type { UnifiedModel, ModelOptions } from '@wegent/chat-core/models'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import type { ChatInputHandle, ProjectChatControls } from '@/components/chat/ChatInput'
import { WeworkIssueHomeComposer } from '@/features/todo/WeworkIssueHomeComposer'
import { ComposerCatalogContext } from '@/components/chat/composer/ComposerCatalogContext'
import { ComposerProjectSelector, type ComposerInputHandle } from '@wegent/collaboration/composer'
import { RuntimeTokenMetricsIndicator } from '@wegent/collaboration/composer/RuntimeTokenMetricsIndicator'
import { IssueHomeComposer, type IssueHomeTaskComposerProps } from '@wegent/collaboration/platform'
import { createComposerCatalogStore } from '../../../packages/collaboration/src/composer/createComposerCatalogStore'
import { createCollaborationTranslator, type CollaborationProject } from '@wegent/collaboration'
import type { LocalDeviceApp } from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'
import { withoutPersistentMode } from '@wegent/collaboration/controls/model-ui'
import { PersistentWorkingTimer } from '@/components/chat/composer/PersistentWorkingTimer'
import { astra } from './fixtures/models'
import { PersistentModeSetting } from './fixtures/persistentMode'

const meta = {
  title: 'Patterns/ComposerComparison',
  component: BufferedChatInput,
  parameters: {
    docs: {
      description: {
        component:
          'Production desktop chains: ordinary task → BufferedChatInput; record/create → IssueHomeComposer → WeworkIssueHomeComposer → BufferedChatInput. All reach ProjectComposerBody, ProjectChatComposerSurface and ComposerToolbar. Catalog and submission ports use local fixture data; editors and toolbars are not mocked. / 三条生产链共用真实编辑器、表面和工具栏，仅目录与提交端口使用本地数据。',
      },
    },
  },
} satisfies Meta<typeof BufferedChatInput>
export default meta
type Story = StoryObj<Record<string, never>>
const listEmpty = async () => []
const projects: CollaborationProject[] = ['local', 'backend'].map((store, index) => ({
  id: 'example-' + index,
  public_id: 'example-' + index,
  project_key: 'DEMO-' + index,
  name: store === 'local' ? 'Example local project' : 'Example cloud project',
  description: '',
  project_store: store as 'local' | 'backend',
  task_provider: 'local',
  provider_config: {},
  created_by_user_id: 1,
  status: 'active',
  tags: [],
  version: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}))
const models: UnifiedModel[] = [
  {
    name: 'example-model',
    modelId: 'example-model',
    displayName: 'Example model',
    type: 'runtime',
    provider: 'local',
    config: {
      weworkModelKind: 'codex-official',
      ui: {
        family: 'codex-official',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
      },
    },
  },
]
function useTaskControls(
  port?: Pick<IssueHomeTaskComposerProps, 'attachments' | 'onFileSelect' | 'onRemoveAttachment'>,
  choices = models
): ProjectChatControls {
  const [selectedModel, setSelectedModel] = useState<UnifiedModel | null>(choices[0])
  const [selectedModelOptions, setOptions] = useState<ModelOptions>({ reasoning_effort: 'medium' })
  return {
    models: choices,
    skills: [],
    selectedModel,
    selectedModelOptions,
    isModelSelectionReady: true,
    selectedSkills: [],
    attachments: port?.attachments ?? [],
    uploadingFiles: new Map(),
    errors: new Map(),
    isOptionsLocked: false,
    setSelectedModel,
    setSelectedModelAndOptions: (model, options) => {
      setSelectedModel(model)
      setOptions(options)
    },
    setSelectedModelOption: (key, value) => setOptions(current => ({ ...current, [key]: value })),
    toggleSkill: () => {},
    handleFileSelect: async files => port?.onFileSelect(files),
    removeAttachment: async id => port?.onRemoveAttachment(id),
    listLocalSkills: listEmpty,
    listLocalApps: listEmpty,
  }
}
function TaskPort({ ref: inputRef, ...props }: IssueHomeTaskComposerProps) {
  const controls = useTaskControls(props)
  return (
    <BufferedChatInput
      inputRef={inputRef}
      value={props.value}
      onChange={props.onChange}
      onDraftEdit={props.onDraftChange}
      onSubmit={value => props.onSubmit(value ?? props.value)}
      disabled={props.disabled}
      requireText
      placeholder={props.placeholder}
      variant="desktop"
      presentation="chat"
      alwaysShowComposerToolbar
      showProjectWorkBar={false}
      showWorkspaceMenu={false}
      showPluginPicker={false}
      toolbarLeadingContext={
        <>
          {props.projectControl}
          {props.ownerControl}
        </>
      }
      projectChat={controls}
      error={props.error}
      externalMentionCandidates={props.members}
      mentionScope="external"
      inputTestId="catalog-created-task-input"
    />
  )
}
function IssueExample({ creation = false }) {
  const { t, i18n } = useTranslation('componentCatalog')
  const translate = createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')
  const input = useRef<ComposerInputHandle>(null)
  const [value, onChange] = useState('')
  const [projectId, onSelectProject] = useState(projects[0].id)
  const [result, setResult] = useState('')
  return (
    <section
      className="min-w-0 space-y-3"
      data-testid={creation ? 'catalog-creation-composer' : 'catalog-record-composer'}
    >
      <h2 className="text-base font-medium">{t(creation ? 'createTask' : 'recordIssue')}</h2>
      <IssueHomeComposer
        ref={input}
        value={value}
        onChange={onChange}
        onSubmit={async text => {
          setResult(text)
          return true
        }}
        pending={false}
        members={[
          { id: 2, user_id: 2, user_name: 'Alex', email: 'alex@example.test', role: 'Developer' },
        ]}
        projects={projects}
        projectId={projectId}
        onSelectProject={onSelectProject}
        translate={translate}
        placeholder={t('inputHint')}
        projectLabel={t('project')}
        memberLabel={t('person')}
        error={null}
        renderTaskComposer={port => (
          <WeworkIssueHomeComposer
            {...port}
            renderTaskComposer={taskPort => <TaskPort {...taskPort} />}
          />
        )}
      />
      <output aria-live="polite">{result}</output>
    </section>
  )
}
function useExampleCatalog() {
  return useMemo(
    () => ({
      appsStore: createComposerCatalogStore<LocalDeviceApp>(),
      catalogEvents: {},
      listApps: listEmpty,
      listSkills: listEmpty,
    }),
    []
  )
}

function Comparison() {
  const controls = useTaskControls()
  const { t } = useTranslation('componentCatalog')
  const catalog = useExampleCatalog()
  const [value, onChange] = useState('')
  const [project, onProject] = useState(projects[0].id)
  const [result, setResult] = useState('')
  return (
    <AppPreferencesContext.Provider value={{ preferences: defaultAppPreferences, loaded: true }}>
      <ComposerCatalogContext.Provider value={catalog}>
        <div className="grid min-w-0 gap-8 lg:grid-cols-3">
          <section className="min-w-0 space-y-3" data-testid="catalog-ordinary-composer">
            <h2 className="text-base font-medium">{t('ordinaryTask')}</h2>
            <BufferedChatInput
              value={value}
              onChange={onChange}
              onSubmit={text => setResult(text ?? value)}
              disabled={false}
              requireText
              variant="desktop"
              presentation="chat"
              placeholder={t('inputHint')}
              alwaysShowComposerToolbar
              showProjectWorkBar={false}
              showWorkspaceMenu={false}
              showPluginPicker={false}
              projectChat={controls}
              toolbarLeadingContext={
                <ComposerProjectSelector
                  value={project}
                  options={projects.map(p => ({ value: p.id, label: p.name }))}
                  onChange={onProject}
                  label={t('project')}
                  testId="catalog-ordinary-project"
                />
              }
              inputTestId="catalog-ordinary-task-input"
            />
            <output aria-live="polite">{result}</output>
          </section>
          <IssueExample />
          <IssueExample creation />
        </div>
      </ComposerCatalogContext.Provider>
    </AppPreferencesContext.Provider>
  )
}
export const ThreeProductionFlows: Story = {
  render: () => <Comparison />,
  play: async ({ canvasElement }) => {
    const region = canvasElement.querySelector<HTMLElement>(
      '[data-testid="catalog-creation-composer"]'
    )!
    await userEvent.click(within(region).getByTestId('personal-home-new-issue'))
  },
}

const persistentModels = [astra, ...models]

function PersistentCommandsExample() {
  const { t } = useTranslation('componentCatalog')
  const controls = useTaskControls(undefined, persistentModels)
  const catalog = useExampleCatalog()
  const [enabled, setEnabled] = useState(false)
  const [goal, setGoal] = useState(false)
  const [value, onChange] = useState('')
  const [startedAt, setStartedAt] = useState<number>()
  const [result, setResult] = useState('')
  const running = startedAt !== undefined
  return (
    <AppPreferencesContext.Provider
      value={{
        preferences: { ...defaultAppPreferences, persistentModeEnabled: enabled },
        loaded: true,
      }}
    >
      <ComposerCatalogContext.Provider value={catalog}>
        <section className="flex min-h-96 w-full max-w-2xl flex-col gap-3">
          <PersistentModeSetting
            enabled={enabled}
            onChange={checked => {
              setEnabled(checked)
              if (!checked && controls.selectedModel) {
                controls.setSelectedModelAndOptions?.(
                  controls.selectedModel,
                  withoutPersistentMode(controls.selectedModelOptions)
                )
              }
            }}
          />
          <p className="min-h-44 flex-1 text-sm text-text-secondary">
            {t('persistentCommandsHint')}
          </p>
          {running && <PersistentWorkingTimer timing={{ state: 'working', startedAt }} />}
          <BufferedChatInput
            value={value}
            onChange={onChange}
            onSubmit={(text, options) => {
              const persistent = controls.selectedModelOptions.reasoning === 'persistent'
              const label = goal
                ? 'goalDraft'
                : options?.guideWhenBusy
                  ? 'followUp'
                  : persistent
                    ? 'persistentTask'
                    : 'ordinaryTask'
              setResult(t(label) + ' · ' + (text ?? value))
              if (!goal && !running && persistent) setStartedAt(Date.now())
              setGoal(false)
            }}
            goalDraftActive={goal}
            onSetGoal={() => setGoal(true)}
            onCancelGoalDraft={() => setGoal(false)}
            isStreaming={running}
            isPersistentTurnActive={running}
            onPause={() => setStartedAt(undefined)}
            disabled={false}
            requireText
            variant="desktop"
            presentation="chat"
            alwaysShowComposerToolbar
            showProjectWorkBar={false}
            showWorkspaceMenu={false}
            showPluginPicker={false}
            projectChat={controls}
          />
          <output className="break-words text-sm text-text-secondary">{result}</output>
        </section>
      </ComposerCatalogContext.Provider>
    </AppPreferencesContext.Provider>
  )
}

export const PersistentCommands: Story = { render: () => <PersistentCommandsExample /> }

type PreviewMessage = QueuedWorkbenchMessage & Pick<ComposerMessageStep, 'mode'>

const exampleSequence = [
  { mode: 'normal', content: '阅读失败日志，梳理已知现象和可能的触发条件。' },
  { mode: 'goal', content: '定位根因，修复问题并通过相关测试。' },
  { mode: 'normal', content: '总结修复内容和验证结果，列出需要人工确认的事项。' },
] satisfies QuickPhraseGroup['steps']

function sequenceStep(mode: QuickPhraseMode = 'normal', content = ''): ComposerMessageStep {
  return { id: crypto.randomUUID(), mode, content }
}

function startFirstWaiting(queue: PreviewMessage[]): PreviewMessage[] {
  if (queue.some(message => message.status !== 'queued')) return queue
  const [first, ...rest] = queue
  return first ? [{ ...first, status: 'sending', error: undefined }, ...rest] : queue
}

function MessageSequencePreview() {
  const controls = useTaskControls()
  const catalog = useMemo(
    () => ({
      appsStore: createComposerCatalogStore<LocalDeviceApp>(),
      catalogEvents: {},
      listApps: listEmpty,
      listSkills: listEmpty,
    }),
    []
  )
  const input = useRef<ChatInputHandle>(null)
  const [value, setValue] = useState('')
  const [steps, renderSteps] = useState<ComposerMessageStep[]>([])
  const stepsRef = useRef(steps)
  const stepEditors = useRef<SequenceStepEditors>(new Map())
  const getStepEditors = useCallback(() => stepEditors.current, [])
  const setSteps = (
    update: ComposerMessageStep[] | ((current: ComposerMessageStep[]) => ComposerMessageStep[])
  ) => {
    const next = typeof update === 'function' ? update(stepsRef.current) : update
    stepsRef.current = next
    renderSteps(next)
  }
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<
    { kind: 'save' } | { kind: 'edit'; id: string; content: string } | null
  >(null)
  const [groups, setGroups] = useState<QuickPhraseGroup[]>([
    { id: 'triage', title: '排查并修复问题', steps: exampleSequence },
  ])
  const [queue, setQueue] = useState<PreviewMessage[]>([])
  const [sent, setSent] = useState<PreviewMessage[]>([])
  const [status, setStatus] = useState('')
  const [goalPaused, setGoalPaused] = useState(false)
  const [goalTurns, setGoalTurns] = useState(0)
  const [resumeRequired, setResumeRequired] = useState(false)
  const active = queue.find(message => message.status === 'sending')
  const failed = queue.find(message => message.status === 'failed')
  const goal: RuntimeGoal | null =
    active?.mode === 'goal'
      ? {
          threadId: active.id,
          objective: active.content,
          status: goalPaused ? 'paused' : 'active',
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: Date.parse(active.createdAt),
          updatedAt: Date.parse(active.createdAt),
        }
      : null
  const valid = steps.length > 0 && steps.every(step => step.content.trim())

  function enqueue(messages: ComposerMessageStep[]) {
    const entries: PreviewMessage[] = messages.map(message => ({
      ...message,
      content: message.content.trim(),
      status: 'queued',
      createdAt: new Date().toISOString(),
    }))
    setQueue(current =>
      resumeRequired ? [...current, ...entries] : startFirstWaiting([...current, ...entries])
    )
  }

  function remove(id: string) {
    if (active?.id === id || failed?.id === id) {
      setResumeRequired(true)
      setGoalPaused(false)
      setGoalTurns(0)
    }
    setQueue(current => current.filter(message => message.id !== id))
  }

  return (
    <AppPreferencesContext.Provider
      value={{
        preferences: {
          ...defaultAppPreferences,
          quickPhrases: [
            {
              id: 'review-diff',
              title: '审查变更',
              mode: 'normal',
              content: '审查当前变更并指出风险。',
            },
            ...groups,
          ],
        },
        loaded: true,
      }}
    >
      <ComposerCatalogContext.Provider value={catalog}>
        <section className="mx-auto flex min-h-[60vh] w-full max-w-3xl flex-col">
          <header className="flex items-center justify-between border-b border-border py-3">
            <h1 className="text-base font-semibold">排查构建失败</h1>
            <span className="text-xs text-text-secondary">个人会话</span>
          </header>
          <div className="flex flex-1 flex-col justify-end gap-4 py-6" aria-label="会话">
            <div className="max-w-[80%] self-end rounded-2xl bg-muted px-4 py-2 text-chat">
              最近的构建失败了，帮我查一下。
            </div>
            <p className="text-chat">可以。先从失败日志入手，确定问题发生在哪一步。</p>
            {sent.map(message => (
              <div
                key={message.id}
                className="max-w-[80%] self-end rounded-2xl bg-muted px-4 py-2 text-chat"
              >
                {message.mode === 'goal' && (
                  <span className="mr-2 text-xs text-text-secondary">Goal · 已完成</span>
                )}
                {message.content}
              </div>
            ))}
          </div>
          <BufferedChatInput
            inputRef={input}
            value={value}
            onChange={setValue}
            onSubmit={content => {
              const text = (content ?? value).trim()
              if (!text) return
              if (open) setSteps(current => [...current, sequenceStep('normal', text)])
              else enqueue([sequenceStep('normal', text)])
              setValue('')
            }}
            disabled={false}
            requireText
            variant="desktop"
            presentation="chat"
            hideDraftEditor={open}
            placeholder="随心输入"
            inputTestId="sequence-composer-input"
            alwaysShowComposerToolbar
            showProjectWorkBar={false}
            showWorkspaceMenu={false}
            showPluginPicker={false}
            projectChat={controls}
            queuedMessages={queue.map(message => ({
              ...message,
              notice:
                message.mode === 'goal' && message.status === 'queued' ? 'Goal' : message.notice,
            }))}
            onCancelQueuedMessage={remove}
            onEditQueuedMessage={id => {
              const item = queue.find(message => message.id === id)
              if (item) setDialog({ kind: 'edit', id, content: item.content })
            }}
            onReorderQueuedMessages={(source, target) =>
              setQueue(current => reorderLocalQueuedMessages(current, source, target))
            }
            queuePaused={resumeRequired && !active && !failed}
            onResumeQueue={() => {
              setResumeRequired(false)
              setQueue(startFirstWaiting)
            }}
            goal={goal}
            onPauseGoal={() => setGoalPaused(true)}
            onResumeGoal={() => setGoalPaused(false)}
            onClearGoal={active ? () => remove(active.id) : undefined}
            sequenceMenu={
              open
                ? undefined
                : {
                    hasDraft: steps.length > 0,
                    onSelectGroup: group => {
                      const incoming = group.steps.map(step => ({
                        ...step,
                        id: crypto.randomUUID(),
                      }))
                      setSteps(current => [
                        ...current.filter(step => step.content.trim()),
                        ...incoming,
                      ])
                      setOpen(true)
                    },
                    onOpen: () => {
                      const draft = input.current?.getValue() ?? value
                      if (steps.length === 0) {
                        setSteps([sequenceStep('normal', draft)])
                      } else if (steps.length === 1 && !steps[0].content.trim() && draft.trim()) {
                        setSteps([{ ...steps[0], content: draft }])
                      }
                      setOpen(true)
                    },
                  }
            }
            inputLeadingContext={
              open && (
                <ComposerMessageSequenceEditor
                  id="sequence-draft-panel"
                  steps={steps}
                  readStep={id => {
                    const current = stepsRef.current
                    const index = current.findIndex(step => step.id === id)
                    if (index >= 0) return { step: current[index], index }
                  }}
                  getStepEditors={getStepEditors}
                  valid={valid}
                  onChange={setSteps}
                  onReturn={() => {
                    setOpen(false)
                    window.requestAnimationFrame(() => input.current?.focus())
                  }}
                  onAdd={() => {
                    const step = sequenceStep()
                    setSteps(current => [...current, step])
                    return step.id
                  }}
                  onSave={() => setDialog({ kind: 'save' })}
                  onSubmit={() => {
                    enqueue(steps)
                    setSteps([])
                    setOpen(false)
                    setStatus('消息组已加入发送队列。')
                  }}
                />
              )
            }
          />
          <div
            className="mt-4 flex min-h-10 flex-wrap items-center gap-2 text-xs text-text-secondary"
            aria-label="原型执行反馈"
          >
            {active && (
              <>
                <span className="mr-1">
                  模拟执行{goal && goalTurns > 0 ? ` · Goal 第 ${goalTurns + 1} 轮` : ''}
                </span>
                {goal && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={goalPaused}
                    data-testid="sequence-simulate-turn"
                    onClick={() => {
                      setGoalTurns(value => value + 1)
                      setStatus('Goal 仍在进行，下一条继续等待。')
                    }}
                  >
                    结束中间轮
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={goalPaused}
                  data-testid="sequence-simulate-success"
                  onClick={() => {
                    setSent(current => [...current, active])
                    setQueue(current =>
                      startFirstWaiting(current.filter(message => message.id !== active.id))
                    )
                    setGoalTurns(0)
                    setStatus('当前消息已完成。')
                  }}
                >
                  {goal ? '完成 Goal' : '完成本轮'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="sequence-simulate-failure"
                  onClick={() => {
                    setQueue(current =>
                      current.map(message =>
                        message.id === active.id
                          ? { ...message, status: 'failed', error: '该轮执行失败' }
                          : message
                      )
                    )
                    setGoalPaused(false)
                    setStatus('后续消息等待处理。')
                  }}
                >
                  模拟失败
                </Button>
              </>
            )}
            {failed && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="sequence-simulate-retry"
                onClick={() => {
                  setQueue(current =>
                    current.map(message =>
                      message.id === failed.id
                        ? { ...message, status: 'sending', error: undefined }
                        : message
                    )
                  )
                  setStatus('正在重试当前消息。')
                }}
              >
                重试当前消息
              </Button>
            )}
            <output className="ml-auto" aria-live="polite">
              {status}
            </output>
          </div>
        </section>
        <TextInputDialog
          open={dialog !== null}
          title={dialog?.kind === 'edit' ? '编辑待发送消息' : '保存为快捷短语'}
          label={dialog?.kind === 'edit' ? '消息正文' : '快捷短语名称'}
          initialValue={dialog?.kind === 'edit' ? dialog.content : ''}
          confirmLabel="保存"
          cancelLabel="取消"
          failedLabel="保存失败"
          inputTestId="sequence-dialog-input"
          confirmTestId="sequence-dialog-submit"
          onClose={() => setDialog(null)}
          onSubmit={text => {
            if (dialog?.kind === 'edit') {
              setQueue(current =>
                current.map(message =>
                  message.id === dialog.id ? { ...message, content: text } : message
                )
              )
            } else {
              const [firstStep, ...followingSteps] = steps.map(({ mode, content }) => ({
                mode,
                content,
              }))
              if (!firstStep) return
              setGroups(current => [
                ...current,
                { id: crypto.randomUUID(), title: text, steps: [firstStep, ...followingSteps] },
              ])
              setStatus(`已保存快捷短语「${text}」。`)
            }
          }}
        />
      </ComposerCatalogContext.Provider>
    </AppPreferencesContext.Provider>
  )
}

export const MessageSequence: Story = {
  render: () => <MessageSequencePreview />,
}

function RuntimeTokenMetricsPreview() {
  const { t, i18n } = useTranslation('componentCatalog')
  // Follow the Storybook locale toolbar, as the composer examples do.
  const locale = i18n.language === 'en' ? 'en' : 'zh-CN'
  const snapshots = [
    {
      key: 'covered',
      label: t('runtimeSpeedAndCache'),
      snapshot: {
        speed: {
          tokensPerSecond: 32.4,
          peak: 40,
          recent: [
            { call: 1, tokensPerSecond: 36, estimated: false },
            { call: 2, tokensPerSecond: 21, estimated: true },
            { call: 3, tokensPerSecond: 40, estimated: false },
          ],
          measuredCalls: 3,
          fallbackCalls: 1,
        },
        averageTimeToFirstTokenMs: 800,
        usage: {
          cacheHitPercent: 99.06,
          cachedInputTokens: 26_932_864,
          uncachedInputTokens: 254_574,
          outputTokens: 169_803,
          callCount: 3,
        },
        updatedAt: 1,
      },
    },
    {
      key: 'miss',
      label: t('runtimeCacheMiss'),
      snapshot: {
        speed: {
          tokensPerSecond: 18.2,
          peak: 18.2,
          recent: [{ call: 1, tokensPerSecond: 18.2, estimated: false }],
          measuredCalls: 1,
          fallbackCalls: 0,
        },
        averageTimeToFirstTokenMs: 1_200,
        usage: {
          cacheHitPercent: 0,
          cachedInputTokens: 0,
          uncachedInputTokens: 12_480,
          outputTokens: 842,
          callCount: 1,
        },
        updatedAt: 2,
      },
    },
    {
      key: 'settled',
      label: t('runtimeSettled'),
      snapshot: {
        speed: {
          tokensPerSecond: 27.8,
          peak: 32,
          recent: [
            { call: 1, tokensPerSecond: 24, estimated: false },
            { call: 2, tokensPerSecond: 32, estimated: false },
          ],
          measuredCalls: 2,
          fallbackCalls: 0,
        },
        averageTimeToFirstTokenMs: 640,
        usage: {
          cacheHitPercent: 84.2,
          cachedInputTokens: 8_400,
          uncachedInputTokens: 1_580,
          outputTokens: 320,
          callCount: 2,
        },
        updatedAt: 3,
      },
    },
    {
      key: 'usage-only',
      label: t('runtimeUsageOnly'),
      snapshot: {
        speed: null,
        averageTimeToFirstTokenMs: null,
        usage: {
          cacheHitPercent: 92.4,
          cachedInputTokens: 41_200,
          uncachedInputTokens: 3_384,
          outputTokens: 640,
          callCount: 1,
        },
        updatedAt: 4,
      },
    },
  ]
  return (
    <section className="min-w-0 space-y-4" data-testid="runtime-token-metrics-story">
      <h2 className="text-base font-medium">{t('runtimeTokenMetrics')}</h2>
      <div className="flex flex-wrap items-center gap-4">
        {snapshots.map(({ key, label, snapshot }) => (
          <div key={key} className="rounded-xl border border-border px-3 py-2">
            <div className="mb-1 text-xs text-text-muted">{label}</div>
            <RuntimeTokenMetricsIndicator
              snapshot={snapshot}
              translate={createCollaborationTranslator(locale)}
            />
          </div>
        ))}
      </div>
    </section>
  )
}

export const RuntimeTokenMetrics: Story = {
  render: () => <RuntimeTokenMetricsPreview />,
}
