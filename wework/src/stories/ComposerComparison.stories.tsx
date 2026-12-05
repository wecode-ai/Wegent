import {
  ComposerMessageSequenceEditor,
  type ComposerMessageStep,
} from '@/components/chat/composer/ComposerMessageSequenceEditor'
import { ListOrdered, Plus } from 'lucide-react'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import { Button } from '@wegent/collaboration/markdown/Button'
import { composerIconActionDensity } from '@wegent/collaboration/controls/recipes'
import {
  reorderLocalQueuedMessages,
  type QueuedWorkbenchMessage,
} from '@wegent/chat-core/conversation-queue'
import type { QuickPhraseGroup, QuickPhraseMode } from '@wegent/chat-core/composer-quick-phrases'
import type { RuntimeGoal } from '@/types/api'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import type { UnifiedModel, ModelOptions } from '@wegent/chat-core/models'
import { useMemo, useRef, useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import type { ChatInputHandle, ProjectChatControls } from '@/components/chat/ChatInput'
import { WeworkIssueHomeComposer } from '@/features/todo/WeworkIssueHomeComposer'
import { ComposerCatalogContext } from '@/components/chat/composer/ComposerCatalogContext'
import { ComposerProjectSelector, type ComposerInputHandle } from '@wegent/collaboration/composer'
import { IssueHomeComposer, type IssueHomeTaskComposerProps } from '@wegent/collaboration/platform'
import { createComposerCatalogStore } from '../../../packages/collaboration/src/composer/createComposerCatalogStore'
import { createCollaborationTranslator, type CollaborationProject } from '@wegent/collaboration'
import type { LocalDeviceApp } from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'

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
  port?: Pick<IssueHomeTaskComposerProps, 'attachments' | 'onFileSelect' | 'onRemoveAttachment'>
): ProjectChatControls {
  const [selectedModel, setSelectedModel] = useState<UnifiedModel | null>(models[0])
  const [selectedModelOptions, setOptions] = useState<ModelOptions>({ reasoning_effort: 'medium' })
  return {
    models,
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
function Comparison() {
  const controls = useTaskControls()
  const { t } = useTranslation('componentCatalog')
  const catalog = useMemo(
    () => ({
      appsStore: createComposerCatalogStore<LocalDeviceApp>(),
      catalogEvents: {},
      listApps: listEmpty,
      listSkills: listEmpty,
    }),
    []
  )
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
  const [steps, setSteps] = useState<ComposerMessageStep[]>([])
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
      value={{ preferences: { ...defaultAppPreferences, quickPhrases: groups }, loaded: true }}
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
            placeholder={open ? '输入内容，发送键将其加入这组草稿' : '随心输入'}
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
            onSelectQuickPhraseGroup={group => {
              const incoming = group.steps.map(step => ({ ...step, id: crypto.randomUUID() }))
              setSteps(current => [...current.filter(step => step.content.trim()), ...incoming])
              setOpen(true)
            }}
            toolbarLeadingContext={
              <Button
                type="button"
                variant="unstyled"
                className={`${composerIconActionDensity} inline-flex items-center justify-center rounded-full hover:bg-muted aria-expanded:bg-muted`}
                aria-label="按顺序发送"
                aria-expanded={open}
                aria-controls={open ? 'sequence-draft-panel' : undefined}
                data-testid="composer-message-sequence"
                onClick={() => {
                  if (!open) {
                    const draft = input.current?.getValue() ?? value
                    if (steps.length === 0) {
                      setSteps([sequenceStep('normal', draft)])
                    } else if (steps.length === 1 && !steps[0].content.trim() && draft.trim()) {
                      setSteps([{ ...steps[0], content: draft }])
                    }
                  }
                  setOpen(!open)
                }}
              >
                <ListOrdered className="size-4" aria-hidden="true" />
              </Button>
            }
            inputLeadingContext={
              open && (
                <section
                  id="sequence-draft-panel"
                  className="w-full min-w-0 border-b border-border pb-2"
                  aria-label="顺序发送草稿"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold">
                      消息组{' '}
                      <span className="ml-1 text-xs font-normal tabular-nums text-text-secondary">
                        {steps.length} 条
                      </span>
                    </h2>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="sequence-return"
                      onClick={() => {
                        setOpen(false)
                        input.current?.focus()
                      }}
                    >
                      返回输入框
                    </Button>
                  </div>
                  <ComposerMessageSequenceEditor steps={steps} onChange={setSteps} />
                  <div className="flex flex-wrap items-center gap-1.5 pt-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="sequence-add"
                      onClick={() => setSteps(current => [...current, sequenceStep()])}
                    >
                      <Plus />
                      添加消息
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="sequence-save"
                      disabled={!valid}
                      onClick={() => setDialog({ kind: 'save' })}
                    >
                      保存为快捷短语
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="ml-auto"
                      data-testid="sequence-submit"
                      disabled={!valid}
                      onClick={() => {
                        enqueue(steps)
                        setSteps([])
                        setOpen(false)
                        setStatus('消息组已加入发送队列。')
                      }}
                    >
                      确认发送整组
                    </Button>
                  </div>
                </section>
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
