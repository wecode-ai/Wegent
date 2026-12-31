// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import type { NormalizedRuntimeMessage } from '@wegent/chat-core/runtime'
import {
  runtimeMessageToWorkbenchMessage,
  runtimeTranscriptTurnsToConversationTurns,
} from '@wegent/chat-core/runtime-transcript'
import {
  appendHistory,
  projectRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import { createCollaborationTranslator } from '../i18n'
import { RUNTIME_RETRY_CONTINUATION_PROMPT } from '../execution/retryRuntimeConversation'
import { ConversationTranslationProvider } from './ConversationTranslation'
import { createMessageSkillIndex, UserMessage } from './UserMessage'
import { CONNECTOR_AUTH_CONTINUATION_PREFIX } from './connectorAuth'
import { MarkdownServicesProvider, browserMarkdownServices } from '../markdown/MarkdownServices'
import { ToolInteractionServicesProvider } from './ToolInteractionServices'
import { AssistantMessage } from './AssistantMessage'
import { MessageList } from './MessageList'
import { MainComposerActionContext } from './mainComposerAction'

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
const images = {
  identity: (image: { id?: number }) => String(image.id),
  load: vi.fn(),
  download: vi.fn(),
}
const content = '委派任务 internal-task-42 已结束(done)。Read the task and report its result.'
function message(source?: WorkbenchMessage['source']): WorkbenchMessage {
  return {
    id: 'activity',
    role: 'user',
    status: 'done',
    content,
    createdAt: '2026-11-05T09:00:00Z',
    source,
  }
}
function render(children: ReactNode, language = 'zh-CN') {
  act(() =>
    root.render(
      <ConversationTranslationProvider translate={createCollaborationTranslator(language)}>
        {children}
      </ConversationTranslationProvider>
    )
  )
}

it('renders connection delivery as an attributed note without human message actions', () => {
  const note = {
    ...message({ source: 'connection_event', sourceName: '发布文档' }),
    content: '发布文档 · 继续检查更新',
  }
  render(<UserMessage message={note} services={{ images }} editable onStartEdit={vi.fn()} />)
  expect(container.querySelector('[data-testid="connection-event-message"]')?.textContent).toBe(
    '已收到连接事件，继续处理 · 发布文档'
  )
  expect(container.querySelector('button')).toBeNull()
  expect(container.querySelector('[data-testid="message-hover-region"]')).toBeNull()
})

it('presents only host-issued authorization continuations as status updates', () => {
  const ordinary = message()
  const resumed = { ...ordinary, id: CONNECTOR_AUTH_CONTINUATION_PREFIX + 'test' }
  render(<UserMessage message={resumed} services={{ images }} editable />)
  expect(container.textContent).toBe('已授权，继续任务')
  expect(container.querySelector('button, textarea')).toBeNull()
  render(<UserMessage message={ordinary} services={{ images }} editable />)
  expect(container.textContent).toContain(content)
})

it('updates a mounted skill link when a home-relative alias becomes ambiguous', () => {
  const lookup = createMessageSkillIndex()
  const changes = new EventTarget()
  const open = vi.fn()
  let skills = [{ name: 'build', path: '/home/me/skills/build/SKILL.md' }]
  const skillCatalog = {
    subscribe(notify: () => void) {
      changes.addEventListener('change', notify)
      return () => changes.removeEventListener('change', notify)
    },
    getSkill: (path: string) => lookup(path, skills, '/home/me'),
  }
  const content = '[$build](~/skills/build/SKILL.md)'
  render(
    <MarkdownServicesProvider value={browserMarkdownServices}>
      <UserMessage
        message={{ ...message(), content }}
        services={{ images, skillCatalog }}
        onOpenLocalSkillFile={open}
      />
    </MarkdownServicesProvider>
  )
  const link = container.querySelector<HTMLAnchorElement>('[data-testid^="sent-local-skill-token-"]')!
  link.click()
  expect(open).toHaveBeenCalledWith(skills[0].path)
  act(() => {
    skills = [...skills, { name: 'other', path: '~/skills/build/SKILL.md' }]
    changes.dispatchEvent(new Event('change'))
  })
  expect(link.getAttribute('aria-disabled')).toBe('true')
  link.click()
  expect(open).toHaveBeenCalledTimes(1)
})

it('keeps the localized retry label when native history returns the model instruction', async () => {
  const native: NormalizedRuntimeMessage = {
    role: 'user',
    id: 'native-prompt',
    content: RUNTIME_RETRY_CONTINUATION_PROMPT,
    clientUserMessageId: 'runtime-retry-continuation-test',
  }
  const retry = runtimeMessageToWorkbenchMessage(native)
  const bubble = () => container.querySelector('[data-testid="user-message-content"]')?.textContent
  const copyText = vi.fn().mockResolvedValue(undefined)
  render(
    <MarkdownServicesProvider value={{ ...browserMarkdownServices, copyText }}>
      <UserMessage message={retry} services={{ images }} />
    </MarkdownServicesProvider>
  )
  expect(bubble()).toBe('继续')
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="copy-message-button"]')?.click()
  )
  expect(copyText).toHaveBeenCalledExactlyOnceWith('继续')
  render(<UserMessage message={retry} services={{ images }} />, 'en')
  expect(bubble()).toBe('Continue')
  render(<UserMessage message={retry} services={{ images }} editing />)
  expect(container.querySelector('[data-testid="edit-user-message-textarea"]')?.textContent).toBe(
    '继续'
  )
  const human = runtimeMessageToWorkbenchMessage({ ...native, clientUserMessageId: 'typed' })
  render(<UserMessage message={human} services={{ images }} />)
  expect(bubble()).toBe(RUNTIME_RETRY_CONTINUATION_PROMPT)
  render(<UserMessage message={{ ...retry, content: 'Updated guidance' }} services={{ images }} />)
  expect(bubble()).toBe('Updated guidance')
  render(<UserMessage message={{ ...retry, runtimeGuidance: true }} services={{ images }} />)
  expect(bubble()).toBe(RUNTIME_RETRY_CONTINUATION_PROMPT)
})

it('keeps sent assistant execution references as labeled tokens', () => {
  const device = encodeURIComponent(JSON.stringify({ deviceId: 'cloud-runner' }))
  const project = encodeURIComponent(
    JSON.stringify({ deviceId: 'cloud-runner', projectKey: 'docs' })
  )
  const content = `检查 [$Build Docs · Cloud Dev](wework-project://${project}) 和 [$Cloud Dev](wework-device://${device})`
  render(
    <MarkdownServicesProvider value={browserMarkdownServices}>
      <UserMessage message={{ ...message(), content }} services={{ images }} />
    </MarkdownServicesProvider>
  )
  expect(container.querySelector('[data-composer-reference-kind="project"]')?.textContent).toBe(
    'Build Docs · Cloud Dev'
  )
  expect(container.querySelector('[data-composer-reference-kind="device"]')?.textContent).toBe(
    'Cloud Dev'
  )
})

it.each([['zh-CN'], ['en']])('hides explicit host activity in %s without user actions', locale => {
  const onStartEdit = vi.fn()
  render(
    <UserMessage
      message={message({
        source: 'stand_in_activity',
        taskId: 'internal-task-42',
      })}
      services={{ images }}
      editable
      editing
      forceExpanded
      onStartEdit={onStartEdit}
    />,
    locale
  )
  const note = container.querySelector('[data-testid="stand-in-activity-message"]')
  expect(note).toBeNull()
  expect(container.innerHTML).toBe('')
  expect(container.textContent).not.toContain('internal-task-42')
  expect(container.textContent).not.toContain('done')
  expect(container.textContent).not.toContain('Read the task')
  expect(container.querySelector('[data-testid="message-hover-region"]')).toBeNull()
  expect(container.querySelector('button, textarea, input')).toBeNull()
  expect(onStartEdit).not.toHaveBeenCalled()
})

it.each([undefined, { source: 'manual' }, { source: 'stand_in_activity_extra' }])(
  'keeps identical text as a real user bubble without an exact host source marker: %j',
  source => {
    render(<UserMessage message={message(source)} services={{ images }} editable />)
    expect(container.textContent).toContain(content)
    expect(container.querySelector('[data-testid="message-hover-region"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stand-in-activity-message"]')).toBeNull()
  }
)

it('preserves IM source badges and the original IM message body', () => {
  render(
    <UserMessage
      message={message({
        source: 'im',
        channel_type: 'dingtalk',
        channel_label: '钉钉',
      })}
      services={{ images }}
    />
  )
  expect(container.textContent).toContain(content)
  expect(container.querySelector('[data-testid="message-source-badge"]')?.textContent).toContain(
    '钉钉'
  )
  expect(container.querySelector('[data-testid="stand-in-activity-message"]')).toBeNull()
})

it('retains the assistant business result after the host activity marker', () => {
  render(
    <>
      <UserMessage message={message({ source: 'stand_in_activity' })} services={{ images }} />
      <AssistantMessage
        message={{
          ...message(),
          id: 'business-result',
          role: 'assistant',
          content: '会议简报已完成：明天十点讨论发布计划，需确认回滚负责人。',
        }}
        devices={[]}
        imageServices={images}
      />
    </>
  )
  expect(container.textContent).not.toContain('助理主动更新')
  expect(container.textContent).toContain(
    '会议简报已完成：明天十点讨论发布计划，需确认回滚负责人。'
  )
  expect(container.textContent).not.toContain(content)
})

it('preserves the native history origin through transcript projection while hiding the internal trigger', () => {
  const nativeSnapshot: NormalizedRuntimeMessage = {
    id: 'native-activity-message',
    role: 'user',
    status: 'done',
    content,
    source: { source: 'stand_in_activity', taskId: 'internal-task-42', handoffAt: 123 },
    createdAt: '2026-11-05T09:00:00Z',
  }
  const projected = runtimeMessageToWorkbenchMessage(nativeSnapshot)
  expect(projected.source).toEqual(nativeSnapshot.source)
  const [historyUser, historyResult] = projectRuntimeConversationTurns(
    runtimeTranscriptTurnsToConversationTurns([
      {
        id: 'native-history-turn',
        status: 'done',
        items: [
          {
            id: 'activity-item',
            type: 'user_message',
            message: nativeSnapshot,
          },
          {
            id: 'result-item',
            type: 'assistant_text',
            content: '会前简报已整理，并附上相关资料。',
            createdAt: nativeSnapshot.createdAt,
          },
        ],
      },
    ])
  )
  expect(historyUser.source).toEqual(nativeSnapshot.source)
  render(
    <>
      <UserMessage message={historyUser} services={{ images }} editable />
      <AssistantMessage message={historyResult} devices={[]} imageServices={images} />
    </>
  )
  expect(container.querySelector('[data-testid="stand-in-activity-message"]')).toBeNull()
  expect(container.textContent).not.toContain('internal-task-42')
  expect(container.textContent).not.toContain('done')
  expect(container.textContent).toContain('会前简报已整理，并附上相关资料。')
  expect(container.querySelectorAll('[data-testid="message-hover-region"]')).toHaveLength(1)
  expect(container.querySelector('[data-testid="user-message-content"]')).toBeNull()
  expect(projected.content).toBe(nativeSnapshot.content)

  // Only the final response of a host-only turn can act on its recorded work.
  const list = (messages: WorkbenchMessage[], searchMessageId?: string, expanded = true) => (
    <MarkdownServicesProvider value={browserMarkdownServices}>
      <ToolInteractionServicesProvider value={{}}>
        <MessageList
          userMessageServices={{ images }}
          messages={messages}
          searchMessageId={searchMessageId}
          renderActivityResult={(result, activity, original, group) => (
            <section
              data-run={activity.source?.handoffAt}
              data-result={result.id}
              data-previous={group.previousCount}
              data-latest={group.latest}
            >
              {expanded &&
                Array.from({ length: group.previousCount }, (_, index) => {
                  const prior = group.previous(index)
                  return <div key={prior.message.id}>{prior.article}</div>
                })}
              {expanded ? original : result.content}
            </section>
          )}
        />
      </ToolInteractionServicesProvider>
    </MarkdownServicesProvider>
  )
  const earlier = { ...historyResult, id: 'earlier', content: 'Checking' }
  const activityPage = [historyUser, earlier]
  const automated = appendHistory(activityPage, [historyResult])
  render(list(automated))
  expect(container.querySelectorAll('[data-run]')).toHaveLength(1)
  expect(container.querySelector('[data-run="123"]')?.getAttribute('data-result')).toBe(
    historyResult.id
  )
  expect(container.textContent).not.toContain('internal-task-42')
  const human = { ...message(), turnId: historyUser.turnId }
  const withHuman = appendHistory(activityPage, [human, historyResult])
  render(list(withHuman))
  expect(container.querySelector('[data-run]')).toBeNull()
  // A later trigger cannot take back a turn that now has a human prompt.
  render(list(appendHistory(withHuman, [{ ...historyUser, id: 'later-trigger' }])))
  expect(container.querySelector('[data-run]')).toBeNull()
  render(list(automated))
  expect(container.querySelector('[data-run="123"]')?.getAttribute('data-result')).toBe(
    historyResult.id
  )

  // A routine update has a task ID but no handoff stamp.
  const update = (id: string, taskId = 'brief'): WorkbenchMessage[] => [
    { ...message({ source: 'stand_in_activity', taskId }), id: `trigger-${id}`, turnId: id },
    { ...message(), role: 'assistant', id, turnId: id, content: id },
  ]
  const cards = () =>
    Array.from(container.querySelectorAll<HTMLElement>('[data-result]'), ({ dataset }) => [
      dataset.result,
      Number(dataset.previous),
      dataset.latest === 'true',
    ])
  const articles = () =>
    Array.from(container.querySelectorAll('article[data-message-id]'), node =>
      node.getAttribute('data-message-id')
    )
  const first = update('draft')
  const [prompt, response] = update('interruption')
  const interruptions: Partial<WorkbenchMessage>[] = [
    { content: '', runtimeStatus: 'cancelled' },
    { content: 'connector_auth_required\nconnectorSlug=docs\nSign in to continue.' },
  ]
  for (const interruption of interruptions) {
    render(list(appendHistory(first, [prompt, { ...response, ...interruption }])))
    expect(cards()).toEqual([['draft', 0, true]])
    expect(articles()).toEqual(['draft', 'interruption'])
    expect(container.textContent).not.toContain('connector_auth_required')
  }
  const consecutive = appendHistory(first, update('revised'))
  render(list(consecutive))
  expect(cards()).toEqual([['revised', 1, true]])
  const finished = appendHistory(consecutive, update('finished'))
  // The visible result remains the same navigable message while its body changes.
  render(list(finished, undefined, false))
  const anchor = container.querySelector('article[data-message-id="finished"]')
  expect(anchor?.getAttribute('data-message-role')).toBe('assistant')
  expect(anchor?.getAttribute('data-testid')).toBe('message-assistant')
  expect(anchor?.textContent).toContain('finished')
  expect(articles()).toEqual(['finished'])
  render(list(finished))
  expect(cards()).toEqual([['finished', 2, true]])
  expect(container.querySelector('article[data-message-id="finished"]')).toBe(anchor)
  expect(articles()).toEqual(['finished', 'draft', 'revised'])
  expect(anchor?.textContent).toMatch(/draft.*revised.*finished/s)
  render(list(finished, 'draft'))
  const match = container.querySelector('article[data-message-id="draft"]')
  expect(match?.textContent).toContain('draft')
  expect(match?.closest('[data-result]')).toBeNull()

  const mixed = appendHistory(first, [
    ...update('invitation', 'calendar'),
    ...update('revised'),
    { ...message(), id: 'prompt', turnId: 'prompt', content: '请再核对时间' },
  ])
  render(list(mixed))
  expect(cards().at(-1)).toEqual(['revised', 0, true])
  render(list(appendHistory(mixed, update('finished'))))
  expect(cards()).toEqual([
    ['draft', 0, false],
    ['invitation', 0, true],
    ['revised', 0, false],
    ['finished', 0, true],
  ])
  expect(articles()).toEqual(['draft', 'invitation', 'revised', 'prompt', 'finished'])
})

it.each(['zh-CN', 'en'])(
  'event receipts keep model instructions out of conversation content in %s',
  language => {
    render(
      <UserMessage
        message={message({
          source: 'connection_event',
          sourceName: 'Release PR',
        })}
        services={{ images }}
      />,
      language
    )
    expect(
      container.querySelector('[data-testid="connection-event-message"]')?.textContent
    ).toContain('Release PR')
    expect(container.textContent).not.toContain(content)
    expect(container.textContent).toContain(
      language === 'zh-CN' ? '已收到连接事件' : 'Connection event received'
    )
  }
)

it('historical event receipts without source metadata do not expose continuation prompts', () => {
  render(<UserMessage message={message({ source: 'connection_event' })} services={{ images }} />)
  expect(container.textContent).toContain('已收到连接事件')
  expect(container.textContent).not.toContain(content)
})

it('preserves indented code in a wrapped Codex request', () => {
  const prefix = 'context\n## My request for Codex:\n'
  const code = '    if ready:\n        run()  \n'
  const onSubmitEdit = vi.fn()
  render(
    <UserMessage
      message={{ ...message(), content: prefix + code }}
      services={{ images }}
      editing
      onSubmitEdit={onSubmitEdit}
    />
  )
  const send = container.querySelector<HTMLButtonElement>(
    '[data-testid="submit-edit-user-message-button"]'
  )
  act(() => send?.click())
  expect(onSubmitEdit).toHaveBeenCalledExactlyOnceWith(code)
})

it.each(['', '  \t\n'])('submits attachment-only guidance with blank text (%j)', content => {
  const guidance = {
    id: 'guidance-attachment',
    role: 'user',
    status: 'done',
    content,
    createdAt: '2026-11-25T09:00:00Z',
    runtimeGuidance: true,
    attachments: [
      {
        id: 11,
        filename: 'guidance-notes.txt',
        mime_type: 'text/plain',
        file_extension: '.txt',
        file_size: 12,
        status: 'ready',
        local_path: '/tmp/guidance-notes.txt',
      },
    ],
  } satisfies WorkbenchMessage

  const onSubmitEdit = vi.fn()
  render(
    <UserMessage message={guidance} services={{ images }} editing onSubmitEdit={onSubmitEdit} />
  )

  expect(container.querySelector('[data-testid="edit-user-message-form"]')).not.toBeNull()
  const send = container.querySelector<HTMLButtonElement>(
    '[data-testid="submit-edit-user-message-button"]'
  )
  expect(send?.disabled).toBe(false)
  act(() => send?.click())
  expect(onSubmitEdit).toHaveBeenCalledExactlyOnceWith('')
})

function stubCodeBlockResizeObserver() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
}

it('attributes successful Markdown copies only to assistant output', async () => {
  stubCodeBlockResizeObserver()
  const content = [
    '```ts',
    'const x = 1',
    '```',
    '',
    '| A | B |',
    '| --- | --- |',
    '| a | b |',
  ].join('\n')
  const copyText = vi.fn().mockResolvedValue(undefined)
  const onOutputAction = vi.fn()
  const body = { ...message(), content }
  render(
    <MarkdownServicesProvider value={{ ...browserMarkdownServices, copyText }}>
      <ToolInteractionServicesProvider value={{ onOutputAction }}>
        <UserMessage message={body} services={{ images }} />
        <AssistantMessage
          message={{ ...body, role: 'assistant' }}
          devices={[]}
          imageServices={images}
        />
      </ToolInteractionServicesProvider>
    </MarkdownServicesProvider>
  )
  const buttons = (kind: string) =>
    container.querySelectorAll<HTMLButtonElement>(`[data-testid="markdown-${kind}-copy-button"]`)
  await act(async () => buttons('code')[0].click())
  expect(copyText).toHaveBeenCalledOnce()
  expect(onOutputAction).not.toHaveBeenCalled()
  await act(async () => buttons('code')[1].click())
  copyText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
  await act(async () => buttons('table')[1].click())
  expect(onOutputAction.mock.calls).toEqual([['copy', 'code_block']])
  await act(async () => buttons('table')[1].click())
  expect(onOutputAction.mock.calls).toEqual([
    ['copy', 'code_block'],
    ['copy', 'table'],
  ])
})

it('forwards selected code to the main draft with its original indentation', () => {
  stubCodeBlockResizeObserver()
  const append = vi.fn()
  const code = '    if ok:\n      run()'
  const content = ['```text', code, '```'].join('\n')
  render(
    <MainComposerActionContext.Provider value={{ label: 'Add to draft', append }}>
      <MessageList userMessageServices={{ images }} messages={[{ ...message(), content }]} />
    </MainComposerActionContext.Provider>
  )
  const selection = document.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(container.querySelector('pre code')!)
  range.getBoundingClientRect = () => new DOMRect(100, 100, 50, 20)
  selection.removeAllRanges()
  selection.addRange(range)
  try {
    act(() => document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' })))
    const button = document.querySelector<HTMLButtonElement>(
      '[data-testid="add-selection-to-conversation-button"]'
    )
    expect(selection.toString()).toBe(code)
    expect(button).not.toBeNull()
    act(() => button!.click())
    expect(append).toHaveBeenCalledWith(code)
  } finally {
    selection.removeAllRanges()
  }
})

it('reopens the original message editor after a failed Claude edit without sending', () => {
  const edit = vi.fn()
  const retry = vi.fn()
  const switchModel = vi.fn()
  const continueInNewConversation = vi.fn()
  const original = { ...message(), content: 'Original question', turnId: 'original' }
  const reply = {
    ...original,
    id: 'original-reply',
    role: 'assistant' as const,
    content: 'Original reply',
  }
  const failedEdit = {
    ...reply,
    id: 'failed-edit',
    turnId: 'edit:revision',
    status: 'failed' as const,
    content: '',
    error: 'Model rejected the edited prompt',
    errorInfo: { code: 'invalid_message_history' },
  }
  render(
    <MarkdownServicesProvider value={browserMarkdownServices}>
      <ToolInteractionServicesProvider value={{}}>
        <MessageList
          userMessageServices={{ images }}
          messages={[original, reply, failedEdit]}
          canEditLastUserMessage={candidate => candidate.turnId === 'original'}
          onEditLastUserMessage={edit}
          onRetryFailedMessage={retry}
          onSwitchModelForFailedMessage={switchModel}
          onContinueInNewConversation={continueInNewConversation}
        />
      </ToolInteractionServicesProvider>
    </MarkdownServicesProvider>,
    'en'
  )
  const action = container.querySelector<HTMLButtonElement>('[data-testid="assistant-error-retry"]')
  expect(container.textContent).toContain('Message edit failed')
  expect(container.textContent).toContain('Original reply')
  expect(action?.textContent).toBe('Edit again')
  expect(container.querySelector('[data-testid="assistant-error-switch-model-retry"]')).toBeNull()
  expect(
    container.querySelector('[data-testid="assistant-error-continue-in-new-conversation"]')
  ).toBeNull()
  act(() => action?.click())
  expect(
    container.querySelector('[data-message-id="activity"] [data-testid="edit-user-message-form"]')
  ).not.toBeNull()
  expect(edit).not.toHaveBeenCalled()
  expect(retry).not.toHaveBeenCalled()
  expect(switchModel).not.toHaveBeenCalled()
  expect(continueInNewConversation).not.toHaveBeenCalled()
})
