import i18n from '@/i18n'
import { createBufferedComposerModel } from '@/components/layout/bufferedComposerModel'
import { createPaneSubmissionCommands } from '@/components/layout/workbenchPaneSubmissionCommands'
import { createPaneQueueGoalCommands } from '@/components/layout/workbenchPaneQueueGoalCommands'
import {
  createTemporaryChatDraftRevision,
  sendTemporaryChatMessage,
} from '@/components/layout/workspace-panels/temporaryChatSend'
import { createTemporaryChatSession } from '@/components/layout/workspace-panels/temporaryChatSession'
import { sendTemporaryConversationMessage } from '@/components/layout/workspace-panels/temporaryChatConversationSend'
import {
  encodeMessageQuote,
  readMessageQuote,
  projectConversationSearchRegion,
} from '@wegent/collaboration/conversation'
import { createMessageQuoteDraft } from '@/features/todo/standInMessageQuote'
import { createScopedDraftStore } from './scopedDraftStore'
import { createRuntimeContextUsageStore } from '@wegent/chat-core/runtime-context-usage'
import { runtimePaneQueue } from '@/components/layout/workspace-panels/runtimePaneQueues'
import { RuntimeConversationQueue } from '@wegent/collaboration/execution/runtimeConversationQueue'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import type { Attachment, DeviceInfo, RuntimeTaskAddress, UnifiedModel } from '@/types/api'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterAll, describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskModelSelectionControls } from './workbenchContextTypes'
import {
  applyRuntimeConversationAction,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationTurns,
  reconcileRuntimeConversationSnapshot,
} from './runtimeConversationCache'
import { createRuntimeTaskStreamHandlers } from './runtimePaneMessages'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { useWorkbenchAttachments } from './useWorkbenchAttachments'
import { useImageEditSubmission } from '@/components/layout/useImageEditSubmission'
import { WEWORK_MIN_EXECUTOR_VERSION } from '@/lib/device-capabilities'
import {
  buildOptimisticRuntimeWorkspace,
  buildRuntimeTaskCreateHandle,
  friendlyTitleForTask,
  loadTemporaryChatSource,
  prepareRuntimeAttachmentsForDevice,
  prepareRuntimeQuestionResponse,
  resolveRuntimeTaskCreateWorkspacePath,
  resolveTemporaryChatSource,
  runtimeExecutablePathForTarget,
  runtimeSendError,
  runtimeThreadId,
  useWorkbenchRuntimeMessaging,
} from './useWorkbenchRuntimeMessaging'
import { initialWorkbenchState } from './workbenchReducer'
import { subscribeBusinessEvents } from '@/telemetry/businessEvents'
import { sanitizeAnalyticsProperties } from '@/telemetry/client'

// Launch diagnostics span two animation frames. Let both callbacks run before
// Vitest closes the worker's console channel, including for the last side chat.
afterAll(async () => {
  await new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  )
})

test('queues saved image comments in a temporary chat and restores them as attachment data', async () => {
  const image: Attachment = {
    id: 1,
    filename: 'layout.png',
    file_size: 3,
    mime_type: 'image/png',
    file_extension: '.png',
    created_at: '',
    status: 'ready',
    image_markup_comments: [{ x: 36.7, y: 50.4, text: 'Look here' }],
  }
  const enqueue = vi.fn<(message: RuntimePaneQueuedMessage) => void>()
  const context = {
    address: { deviceId: 'device', taskId: 'task' },
    active: true,
    busy: true,
    input: '',
    instanceId: 'temporary',
    attachmentSelection: temporaryAttachments([image]),
    canSendWithCurrentModel: () => true,
    sessionCommands: { isCurrent: () => true, getDraftEditVersion: () => 0 },
    readDraftRevision: () => 0,
    setError: vi.fn(),
    setInput: vi.fn(),
    setTrialGuide: vi.fn(),
    conversationQueue: { enqueue },
  } as unknown as Parameters<typeof sendTemporaryChatMessage>[0]
  expect(await sendTemporaryChatMessage(context)).toBe(true)
  const [[message]] = enqueue.mock.calls
  expect(message.content).toMatch(/36\.7%.*50\.4%.*Look here/)

  const replaceInput = vi.fn()
  const addExistingAttachment = vi.fn()
  const pane = {
    frame: { addExistingAttachment, queuedMessageBusyBlocks: new Map(), queuedMessages: [message] },
    commands: { replaceInput, setQueuedMessages: vi.fn() },
  } as unknown as Parameters<typeof createPaneQueueGoalCommands>[0]
  createPaneQueueGoalCommands(pane).editQueuedMessage(message.id)
  expect(replaceInput).toHaveBeenCalledExactlyOnceWith('')
  expect(addExistingAttachment).toHaveBeenCalledExactlyOnceWith(image)
})

type TemporarySendContext = Parameters<typeof sendTemporaryChatMessage>[0]

function temporaryAttachments(attachments: Attachment[] = []) {
  return {
    attachments,
    captureAttachmentsForScope: () => attachments,
    resetAttachments: vi.fn(),
    mergeAttachmentsForScope: vi.fn(),
  }
}

function temporarySendContext({
  instanceId,
  attachmentSelection = temporaryAttachments(),
  sendRuntimePaneMessage,
  input = '',
  busy = false,
}: {
  instanceId: string
  attachmentSelection?: TemporarySendContext['attachmentSelection']
  sendRuntimePaneMessage: TemporarySendContext['sendRuntimePaneMessage']
  input?: string
  busy?: boolean
}): TemporarySendContext {
  const address = { deviceId: 'device', taskId: 'task' }
  let submitting = false
  return {
    address,
    source: address,
    active: true,
    readOnly: false,
    nativeConversation: false,
    historySource: undefined,
    scopedHistory: { available: true },
    paneStatus: { isBusy: false },
    taskModelIdentityPending: false,
    sendConversationMessage: vi.fn(),
    t: (key: string) => key,
    goalDraftActive: false,
    createTask: vi.fn(),
    lifecycleStore: new RuntimeTaskLifecycleStore(instanceId),
    createTemporaryRuntimeTask: vi.fn(),
    currentProject: null,
    input,
    busy,
    conversationQueue: { enqueue: vi.fn() },
    queuePort: {},
    instanceId,
    attachmentSelection,
    selectedModelFields: {},
    runtimeContext: undefined,
    sendQueuedMessageAsGuidance: vi.fn(),
    sendRuntimePaneMessage,
    interruptAndSendRuntimePaneMessage: vi.fn(),
    sendEphemeral: false,
    canSendWithCurrentModel: () => true,
    sessionStartFields: {},
    updateAddress: vi.fn(),
    setInput: vi.fn(),
    setError: vi.fn(),
    setTrialGuide: vi.fn(),
    setSending: vi.fn(),
    setMessages: vi.fn(),
    setAddress: vi.fn(),
    setGoalDraftActive: vi.fn(),
    setAcceptedSourceMessageIds: vi.fn(),
    readDraftRevision: () => 0,
    sessionCommands: {
      isCurrent: () => true,
      markCreatedAddress: vi.fn(),
      nativeSubmissionPending: () => submitting,
      setNativeSubmissionPending: (value: boolean) => {
        submitting = value
      },
      getDraftEditVersion: () => 0,
    },
  } as unknown as TemporarySendContext
}

test('admits the next draft to the opening side chat queue and binds it to the created task', async () => {
  const queue = new RuntimeConversationQueue<number>()
  const context = temporarySendContext({
    instanceId: 'opening-side-chat',
    sendRuntimePaneMessage: vi.fn(),
  })
  const lifecycleStore = context.lifecycleStore
  context.address = null
  context.createTask = undefined
  context.conversationQueue = queue
  let finish!: (address: RuntimeTaskAddress | false) => void
  context.createTemporaryRuntimeTask = vi.fn(
    () =>
      new Promise<RuntimeTaskAddress | false>(resolve => {
        finish = resolve
      })
  )

  const opening = sendTemporaryChatMessage(context, 'first')
  expect(context.sessionCommands.nativeSubmissionPending()).toBe(true)
  await expect(sendTemporaryChatMessage(context, 'new draft')).resolves.toBe(true)
  expect(context.createTemporaryRuntimeTask).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot()).toMatchObject([{ content: 'new draft', status: 'queued' }])
  expect(context.setInput).toHaveBeenCalledTimes(2)

  const target = { deviceId: 'device', taskId: 'opened-task' }
  finish(target)
  await expect(opening).resolves.toBe(true)
  expect(queue.getSnapshot()).toEqual([])
  expect(runtimePaneQueue(lifecycleStore, target, 'opening-side-chat').getSnapshot()).toMatchObject(
    [{ content: 'new draft', status: 'queued' }]
  )
})

test('hands off a burst once when an optimistic side-chat address already has messages', async () => {
  const context = temporarySendContext({
    instanceId: 'opening-side-chat',
    sendRuntimePaneMessage: vi.fn(),
  })
  context.address = null
  context.createTask = undefined
  const queue = runtimePaneQueue(context.lifecycleStore, null, context.instanceId)
  context.conversationQueue = queue
  const target = { deviceId: 'device', taskId: 'optimistic-task' }
  const bound = runtimePaneQueue(context.lifecycleStore, target, context.instanceId)
  let finish!: (address: RuntimeTaskAddress | false) => void
  let showOptimisticAddress!: () => void
  const pendingAddress = { ...target, taskId: 'pending-task' }
  context.createTemporaryRuntimeTask = (_, options) =>
    new Promise<RuntimeTaskAddress | false>(resolve => {
      showOptimisticAddress = () => void options?.onRuntimeTaskOptimisticOpen?.(pendingAddress)
      finish = resolve
    })
  const opening = sendTemporaryChatMessage(context, 'first')
  const burst = Array.from({ length: 32 }, (_, index) => 'draft ' + index)
  await sendTemporaryChatMessage(context, burst[0])
  showOptimisticAddress()
  expect(context.setAddress).toHaveBeenCalledWith(pendingAddress)
  const provisional = { ...context, address: pendingAddress, opening: true }
  for (const text of burst.slice(1)) await sendTemporaryChatMessage(provisional, text)
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
  const [first] = queue.getSnapshot()
  if (!first) throw new Error('Expected an opening draft')
  bound.enqueue({ ...first, content: 'already received' })
  const transferred = vi.fn(() => expect(queue.getSnapshot()).toEqual([]))
  const drained = vi.fn(() => expect(bound.getSnapshot()).toHaveLength(burst.length))
  bound.subscribe(transferred)
  queue.subscribe(drained)
  finish(target)
  await expect(opening).resolves.toBe(true)
  expect(drained).toHaveBeenCalledTimes(1)
  expect(transferred).toHaveBeenCalledTimes(1)
  expect(bound.getSnapshot().map(item => item.content)).toEqual([
    'already received',
    ...burst.slice(1),
  ])
})

test('retains the queued next draft when opening the first side chat fails', async () => {
  const queue = new RuntimeConversationQueue<number>()
  const context = temporarySendContext({
    instanceId: 'opening-failed-side-chat',
    sendRuntimePaneMessage: vi.fn(),
  })
  context.address = null
  context.createTask = undefined
  context.conversationQueue = queue
  const session = createTemporaryChatSession()
  const observe = (address: RuntimeTaskAddress | null) =>
    session.observe({
      instanceId: context.instanceId,
      address,
      opening: Boolean(address),
      initialAddress: null,
      initialInput: '',
      writeDraft: vi.fn(),
      autoSubmitInitialInput: false,
      sendInitialInput: vi.fn(),
      modelPending: false,
      active: true,
      readOnly: false,
      sendEphemeral: true,
      hideProcessing: false,
      markReadWhenActive: false,
      messageViewId: context.instanceId,
      lifecycleStore: context.lifecycleStore,
      contextUsageStore: createRuntimeContextUsageStore(),
      loadTranscript: vi.fn(),
      subscribeStream: () => () => {},
      queue,
      queuePort: () => context.queuePort,
    })
  let observation = observe(null)
  let unsubscribe = observation.subscribe(vi.fn())
  context.sessionCommands = observation.commands
  context.setError = observation.commands.setError
  context.setAddress = context.updateAddress = address => {
    unsubscribe()
    observation = observe(address)
    unsubscribe = observation.subscribe(vi.fn())
  }
  const provisional = { deviceId: 'device', taskId: 'pending' }
  let fail!: () => void
  context.createTemporaryRuntimeTask = vi.fn<typeof context.createTemporaryRuntimeTask>(
    (_message, options) =>
      new Promise<false>(resolve => {
        fail = () => {
          options?.onError?.('Source not ready')
          resolve(false)
        }
        void options?.onRuntimeTaskOptimisticOpen?.(provisional)
      })
  )

  const opening = sendTemporaryChatMessage(context, 'first')
  expect(context.sessionCommands.nativeSubmissionPending()).toBe(true)
  await expect(sendTemporaryChatMessage(context, 'new draft')).resolves.toBe(true)
  expect(queue.getSnapshot()).toMatchObject([{ content: 'new draft', status: 'queued' }])

  const pending = { ...context, address: provisional, opening: true }
  await expect(sendTemporaryChatMessage(pending, 'another draft')).resolves.toBe(true)
  fail()
  await expect(opening).resolves.toBe(false)
  const failure = observation.getSnapshot().error
  unsubscribe()
  expect(failure).toBe('Source not ready')
  expect(context.sessionCommands.nativeSubmissionPending()).toBe(false)
  expect(queue.getSnapshot()).toMatchObject([
    { content: 'new draft', status: 'queued' },
    { content: 'another draft', status: 'queued' },
  ])
  expect(context.createTemporaryRuntimeTask).toHaveBeenCalledTimes(1)
})

test.each([
  ['successful transport', false, 'Send the current draft'],
  ['busy queue', true, 'Send the current draft'],
  ['image-only follow-up', false, ''],
] as const)('keeps a newer draft attachment through a pending %s', async (_label, busy, input) => {
  const submitted: Attachment = {
    id: -1,
    filename: 'submitted.png',
    file_size: 3,
    mime_type: 'image/png',
    file_extension: '.png',
    created_at: '',
    status: 'ready',
    local_path: '/tmp/submitted.png',
  }
  const newer: Attachment = { ...submitted, id: -2, filename: 'newer.png' }
  const { result } = renderHook(() => useWorkbenchAttachments({ scopeKey: 'pending-send' }))
  act(() => result.current.addExistingAttachment(submitted))
  let finishSend!: () => void
  const sendRuntimePaneMessage = vi.fn(
    (_request: unknown, handlers: { onError?: (message: string) => void }) =>
      new Promise<boolean>(resolve => {
        finishSend = () => {
          if (busy) handlers.onError?.(i18n.t('workbench.runtime_task_running_message'))
          resolve(!busy)
        }
      })
  )
  const context = temporarySendContext({
    instanceId: 'pending-send',
    attachmentSelection: result.current,
    sendRuntimePaneMessage,
    input,
  })

  let sending!: Promise<boolean>
  act(() => {
    sending = sendTemporaryChatMessage(context)
  })
  expect(sendRuntimePaneMessage.mock.calls[0]?.[0]).toMatchObject({
    message: input,
    attachments: [submitted],
  })
  act(() => result.current.addExistingAttachment(newer))
  await act(async () => {
    finishSend()
    await expect(sending).resolves.toBe(true)
  })

  expect(sendRuntimePaneMessage).toHaveBeenCalledOnce()
  expect(result.current.attachments).toEqual([newer])
})

test('reuses a ready remote draft attachment for a comment-only image edit', async () => {
  const existing: Attachment = {
    ...attachment,
    id: 77,
    filename: 'remote-draft.png',
    status: 'ready',
    local_path: '/tmp/remote-draft.png',
    image_markup_comments: [{ x: 10, y: 20, text: 'Existing' }],
  }
  const source = new File(['image'], 'remote-draft.png', { type: 'image/png' })
  const upload = vi.fn()
  let submitted: Attachment[] = []
  const submit = vi.fn(
    async (_message: string, options: { standaloneAttachments?: Attachment[] }) => {
      submitted = options.standaloneAttachments ?? []
      return true
    }
  )
  const releaseDraftAttachment = vi.fn()
  const { result } = renderHook(() =>
    useImageEditSubmission({
      enabled: true,
      scope: 'reuse-remote',
      attachmentScope: 'reuse-remote-draft',
      upload,
      submit,
      releaseDraftAttachment,
      getDraftAttachment: id => (id === 77 ? existing : undefined),
    })
  )

  await act(async () => {
    await expect(
      result.current!.submit(
        {
          name: source.name,
          mimeType: source.type,
          loadFile: async () => source,
          draftAttachmentId: 77,
        },
        { kind: 'comment', comments: [{ x: 50, y: 50, text: 'New' }] }
      )
    ).resolves.toBe(true)
  })

  expect(submitted).toEqual([expect.objectContaining({ id: 77, image_markup_comments: undefined })])
  expect(upload).not.toHaveBeenCalled()
  expect(releaseDraftAttachment).toHaveBeenCalledExactlyOnceWith('reuse-remote-draft', 77)
})

test('retries the real image-edit source read before releasing its draft', async () => {
  const { resolvePreparingAttachments } = await import('@/lib/runtime-attachments')
  const source = new File(['image'], 'retry-comment.png', { type: 'image/png' })
  const loadFile = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary read failure'))
    .mockResolvedValueOnce(source)
  const upload = vi.fn().mockResolvedValue({
    ...attachment,
    id: 42,
    filename: 'retry-comment.png',
    status: 'ready',
  })
  let submitted: Attachment[] = []
  const submit = vi.fn(
    async (_message: string, options: { standaloneAttachments?: Attachment[] }) => {
      submitted = options.standaloneAttachments ?? []
      return true
    }
  )
  const releaseDraftAttachment = vi.fn()
  const { result } = renderHook(() =>
    useImageEditSubmission({
      enabled: true,
      scope: 'retry-comment',
      attachmentScope: 'retry-comment-draft',
      upload,
      submit,
      releaseDraftAttachment,
    })
  )

  await act(async () => {
    await expect(
      result.current!.submit(
        {
          name: source.name,
          mimeType: source.type,
          loadFile,
          draftAttachmentId: 10,
        },
        { kind: 'comment', comments: [{ x: 50, y: 50, text: 'Retry me' }] }
      )
    ).resolves.toBe(true)
  })

  await expect(resolvePreparingAttachments(submitted)).rejects.toThrow('temporary read failure')
  expect(releaseDraftAttachment).not.toHaveBeenCalled()
  const [prepared] = await resolvePreparingAttachments(submitted)
  await waitFor(() =>
    expect(releaseDraftAttachment).toHaveBeenCalledExactlyOnceWith('retry-comment-draft', 10)
  )
  expect(prepared).toMatchObject({ id: 42, status: 'ready' })
  expect(loadFile).toHaveBeenCalledTimes(2)
})

test.each([
  ['unchanged', false, true],
  ['newer', true, false],
] as const)(
  'restores a native non-transactional draft only while revision is %s',
  async (_label, newer, restored) => {
    const { result } = renderHook(() =>
      useWorkbenchAttachments({ scopeKey: `native-restore-${newer}` })
    )
    let draftEditVersion = 0
    const setInput = vi.fn()
    const context = temporarySendContext({
      instanceId: `native-restore-${newer}`,
      attachmentSelection: result.current,
      sendRuntimePaneMessage: vi.fn(),
    })
    context.nativeConversation = true
    context.address = null
    context.setInput = setInput
    context.readDraftRevision = () => draftEditVersion
    context.createTask = vi.fn(async () => {
      if (newer) draftEditVersion += 1
      return false
    })

    await expect(sendTemporaryChatMessage(context, 'Keep this native draft')).resolves.toBe(false)

    expect(setInput).toHaveBeenCalledWith('')
    if (restored) expect(setInput).toHaveBeenLastCalledWith('Keep this native draft')
    else expect(setInput).toHaveBeenCalledOnce()
  }
)

function assistantQuoteContext(draft: ReturnType<typeof createMessageQuoteDraft>) {
  const context = temporarySendContext({
    instanceId: 'assistant',
    sendRuntimePaneMessage: vi.fn(),
  })
  context.nativeConversation = true
  context.isAssistantView = true
  context.quoteDraft = draft
  context.readDraftRevision = draft.revision
  context.conversationQueue = new RuntimeConversationQueue()
  context.queuePort = {
    lifecycle: () => 0,
    lifecycleChanged: () => false,
    isBusyError: () => false,
    sendFailedText: 'Failed',
    guidanceFailedText: 'Failed',
    send: vi.fn(),
    guide: vi.fn(),
  }
  return context
}

function installQuoteWorkers() {
  const workers: QuoteWorker[] = []
  class QuoteWorker {
    onmessage?: (event: { data: string }) => void
    onerror?: () => void
    postMessage() {
      workers.push(this)
    }
    terminate() {}
  }
  vi.stubGlobal('Worker', QuoteWorker)
  return workers
}

test('a pending quote follows its conversation across remounts and respects replacement', async () => {
  const owner = createScopedDraftStore()
  const workers = installQuoteWorkers()
  try {
    const first = createMessageQuoteDraft(owner, 'chat')
    const unsubscribe = first.subscribe(() => {})
    const input = { author: 'assistant', format: 'markdown', content: '**Hello**' } as const
    first.quote(input)
    unsubscribe()
    const reopened = createMessageQuoteDraft(owner, 'chat')
    expect(reopened.read()).toHaveProperty('ready')
    expect(createMessageQuoteDraft(owner, 'other').read()).toBe('')
    const source = encodeMessageQuote('assistant', 'Hello')
    workers[0].onmessage?.({ data: source })
    await Promise.resolve()
    expect(reopened.read()).toBe(source)

    reopened.quote(input)
    reopened.quote({ ...input, format: 'text', content: 'New' })
    workers[1].onmessage?.({ data: source })
    await Promise.resolve()
    expect(reopened.read()).toBe(encodeMessageQuote('assistant', 'New'))

    reopened.quote(input)
    workers[2].onerror?.()
    await Promise.resolve()
    expect(createMessageQuoteDraft(owner, 'chat').read()).toEqual({ error: 'failed' })
    expect(createMessageQuoteDraft(owner, 'other').read()).toBe('')

    const context = assistantQuoteContext(reopened)
    const delivered: string[] = []
    context.sendConversationMessage = async message => {
      delivered.push(message.content)
      return { sent: true, error: null }
    }
    reopened.quote(input)
    const sending = sendTemporaryChatMessage(context, 'Reply now')
    const [reserved] = context.conversationQueue.getSnapshot()
    expect(reserved).toMatchObject({ content: 'Reply now', status: 'sending' })
    expect(reopened.read()).toBe('')
    await context.conversationQueue.pump(context.queuePort, false)
    expect(context.conversationQueue.take(reserved.id)).toBeNull()
    expect(delivered).toEqual([])
    reopened.quote({ ...input, format: 'text', content: 'Later' })
    workers[3].onmessage?.({ data: source })
    await expect(sending).resolves.toBe(true)
    expect(delivered).toEqual([source + '\n\nReply now'])
    expect(reopened.read()).toBe(encodeMessageQuote('assistant', 'Later'))
    expect(context.conversationQueue.getSnapshot()).toEqual([])

    reopened.quote(input)
    const rejected = sendTemporaryChatMessage(context, 'Do not send without the quote')
    workers[4].onerror?.()
    await expect(rejected).resolves.toBe(false)
    expect(delivered).toHaveLength(1)
    expect(context.setInput).toHaveBeenLastCalledWith('Do not send without the quote')
    expect(reopened.read()).toEqual({ error: 'failed' })
    expect(context.conversationQueue.getSnapshot()).toEqual([])
  } finally {
    vi.unstubAllGlobals()
  }
})

function bufferedSideChat(
  context: TemporarySendContext,
  readAttachments: ReturnType<typeof useWorkbenchAttachments>['getSnapshot']
) {
  const owner = createScopedDraftStore()
  const text = () => owner.read(context.instanceId).value
  context.setInput = value =>
    owner.write(context.instanceId, typeof value === 'string' ? value : value(text()))
  let edits = 0
  context.sessionCommands.getDraftEditVersion = () => edits
  context.readDraftRevision = createTemporaryChatDraftRevision(
    context.sessionCommands,
    context.quoteDraft,
    readAttachments
  )
  const input = () => ({
    value: text(),
    clearOnSubmit: true,
    readDraftRevision: context.readDraftRevision,
    onDraftEdit: () => edits++,
    onChange: context.setInput,
    onSubmit: (value: string) => sendTemporaryChatMessage(context, value),
  })
  return { text, input, editor: () => createBufferedComposerModel(input()) }
}

test.for([
  { failure: 'preparation', edit: 'text' },
  { failure: 'delivery', edit: 'text' },
  { failure: 'preparation', edit: 'attachment' },
])(
  'a late quote $failure failure preserves the remounted editor’s new $edit',
  async ({ failure, edit }, { onTestFinished }) => {
    const workers = installQuoteWorkers()
    onTestFinished(() => vi.unstubAllGlobals())
    const owner = createScopedDraftStore()
    const draft = createMessageQuoteDraft(owner, 'chat')
    draft.quote({ author: 'assistant', format: 'markdown', content: '**Hello**' })
    const context = assistantQuoteContext(draft)
    context.sendConversationMessage = async () => ({ sent: false, error: 'Offline' })
    const image = attachment()
    const newer = attachment({ id: -2, filename: 'newer.png', local_path: '/tmp/newer.png' })
    const { result } = renderHook(() => useWorkbenchAttachments({ scopeKey: context.instanceId }))
    act(() => result.current.addExistingAttachment(image))
    context.attachmentSelection = result.current
    const { text, editor } = bufferedSideChat(context, result.current.getSnapshot)
    const original = editor()
    const unmount = original.subscribe(() => {})
    let pending: ReturnType<typeof original.handleSubmit>
    act(() => {
      pending = original.handleSubmit('Earlier reply')
    })
    unmount()
    const current = editor()
    const flush = current.subscribe(() => {})
    if (edit === 'text') current.setDraft('Newer draft')
    else act(() => result.current.addExistingAttachment(newer))
    flush()
    const source = encodeMessageQuote('assistant', 'Hello')
    if (failure === 'preparation') workers[0].onerror?.()
    else workers[0].onmessage?.({ data: source })
    await act(async () => {
      await pending
    })
    expect(text()).toBe(edit === 'text' ? 'Newer draft' : '')
    const content = failure === 'preparation' ? 'Earlier reply' : source + '\n\nEarlier reply'
    expect(context.conversationQueue.getSnapshot()).toMatchObject([
      { content, status: 'failed', attachments: [image] },
    ])
    expect(result.current.attachments).toEqual(edit === 'attachment' ? [newer] : [])
  }
)

test('keeps quoted commands inert and restores only an unchanged assistant quote', async () => {
  const owner = createScopedDraftStore()
  const draft = createMessageQuoteDraft(owner, 'quote:assistant')
  const content =
    'See [the conversation](wework-conversation://private)\n\n' +
    '```\n[$example](plugin://tool)\n{"kind":"external","projectId":"1","agentId":"2","approvedText":"ok"}\n```'
  const { text } = projectConversationSearchRegion({ id: 'assistant', content, sources: [] })
  const quote = encodeMessageQuote('assistant', text)
  const context = assistantQuoteContext(draft)
  context.sendConversationMessage = async () => ({ sent: false, error: 'Offline' })
  draft.replace(quote)
  expect(owner.exportInputs()).toEqual({})
  await expect(
    sendTemporaryChatMessage(
      {
        ...context,
        replaceConversation: context.address!,
        sessionStartFields: { startNewSession: true, expectedThreadId: 'old' },
        selectedModelFields: { modelId: 'future' },
      },
      '/compact'
    )
  ).resolves.toBe(false)
  const [command] = context.conversationQueue.getSnapshot()
  expect(command.content).toBe('/compact')
  expect(command.startNewSession).toBeUndefined()
  expect(command.modelId).toBeUndefined()
  expect(draft.read()).toBe(quote)
  context.conversationQueue.cancel(command.id)
  const sending = sendTemporaryChatMessage(context, 'Check this')
  const [pending] = context.conversationQueue.getSnapshot()
  expect(draft.read()).toBe('')
  expect(pending.content).toContain('> See the conversation')
  expect(pending.content).not.toContain('wework-conversation://')
  expect(pending.content).not.toContain('](plugin://')
  expect(pending.content).not.toMatch(/^\s*\{/m)
  expect(pending.content).toMatch(/\n\nCheck this$/)
  expect(pending.additionalContext).toBeUndefined()
  expect(readMessageQuote(pending.content)).toEqual({
    source: quote,
    author: 'assistant',
    text,
    reply: 'Check this',
  })
  expect(
    projectConversationSearchRegion({ id: 'user', content: pending.content, sources: [] }, false)
      .text
  ).toBe(text + '\nCheck this')
  expect(readMessageQuote('> A manual quote\n\nCheck this')).toBeUndefined()
  await expect(sending).resolves.toBe(false)
  expect(draft.read()).toBe(quote)

  const retry = sendTemporaryChatMessage(context, 'Check again')
  const selection = encodeMessageQuote('user', 'New selection')
  draft.replace(selection)
  await expect(retry).resolves.toBe(false)
  expect(draft.read()).toBe(selection)
  expect(context.setInput).toHaveBeenLastCalledWith('')

  const last = sendTemporaryChatMessage(context, 'One more reply')
  draft.replace('Temporary selection')
  draft.replace()
  await expect(last).resolves.toBe(false)
  expect(draft.read()).toBe('')
})

test('sends an appshot image and hidden companion for a draft image comment', async () => {
  const { resolvePreparingAttachments } = await import('@/lib/runtime-attachments')
  const existingComments = [{ x: 25, y: 40, text: 'Existing pin' }]
  const appshot: Attachment = {
    id: 10,
    filename: 'appshot.png',
    file_size: 10,
    mime_type: 'image/png',
    file_extension: '.png',
    created_at: '',
    status: 'ready',
    local_path: '/tmp/appshot.png',
    ui_group_id: 'appshot-capture-1',
    ui_group_role: 'primary',
    ui_kind: 'appshot',
    image_markup_comments: existingComments,
  }
  const companion: Attachment = {
    ...appshot,
    id: 11,
    filename: 'appshot-context.txt',
    mime_type: 'text/plain',
    file_extension: '.txt',
    local_path: '/tmp/appshot-context.txt',
    ui_group_role: 'companion',
    image_markup_comments: undefined,
  }
  const remove = vi.fn().mockResolvedValue(undefined)
  const { result: attachments } = renderHook(() =>
    useWorkbenchAttachments({ scopeKey: 'appshot-comment', deleteAttachment: remove })
  )
  act(() => {
    attachments.current.addExistingAttachment(appshot)
    attachments.current.addExistingAttachment(companion)
  })
  const enqueue = vi.fn()
  const context = temporarySendContext({
    instanceId: 'appshot-comment',
    attachmentSelection: attachments.current,
    sendRuntimePaneMessage: vi.fn(),
  })
  context.onValidatedSubmit = vi.fn()
  context.onValidSubmit = vi.fn()
  context.busy = true
  context.conversationQueue.enqueue = enqueue
  const send = (
    message: string,
    options: { standaloneAttachments?: Attachment[]; draftAttachmentSourceId?: number }
  ) => sendTemporaryChatMessage(context, message, options)
  const upload = vi.fn(async (file: File) => ({
    ...appshot,
    id: 42,
    filename: file.name,
    local_path: '/tmp/appshot-comment.png',
    image_markup_comments: undefined,
  }))
  const { result: editor } = renderHook(() =>
    useImageEditSubmission({
      enabled: true,
      scope: 'appshot-comment',
      attachmentScope: 'appshot-comment',
      upload,
      submit: send,
      releaseDraftAttachment: attachments.current.releaseAttachmentForScope,
    })
  )
  const source = new File(['appshot'], appshot.filename, { type: appshot.mime_type })

  await act(async () => {
    await expect(
      editor.current!.submit(
        {
          name: source.name,
          mimeType: source.type,
          loadFile: async () => source,
          draftAttachmentId: appshot.id,
        },
        {
          kind: 'comment',
          comments: [...existingComments, { x: 70, y: 80, text: 'New pin' }],
        }
      )
    ).resolves.toBe(true)
  })

  expect(context.onValidatedSubmit).toHaveBeenCalledOnce()
  expect(context.onValidSubmit).not.toHaveBeenCalled()
  const [queued] = enqueue.mock.calls[0]!
  expect(queued.content).toMatch(/Existing pin/)
  expect(queued.content).toMatch(/New pin/)
  expect(queued.attachments.map((item: Attachment) => item.filename)).toEqual([
    'appshot.png',
    'appshot-context.txt',
  ])
  expect(
    (await resolvePreparingAttachments(queued.attachments)).map(item => item.local_path)
  ).toEqual(['/tmp/appshot-comment.png', '/tmp/appshot-context.txt'])
  expect(queued.attachments[0]).toMatchObject({
    id: 42,
    status: 'ready',
    local_path: '/tmp/appshot-comment.png',
  })
  await waitFor(() => expect(attachments.current.attachments).toEqual([]))
  expect(remove).not.toHaveBeenCalled()
})

test.each([false, true])(
  'includes saved coordinates in Goal messages (existing task %s)',
  async existing => {
    const objective = 'Inspect the layout'
    const attachment: Attachment = {
      id: 1,
      filename: 'layout.png',
      file_size: 3,
      mime_type: 'image/png',
      file_extension: '.png',
      created_at: '',
      status: 'ready',
      image_markup_comments: [{ x: 36.7, y: 50.4, text: 'Look here' }],
    }
    const sendRuntimeMessage = vi.fn().mockResolvedValue({ accepted: true })
    const sendCurrentInput = vi.fn().mockResolvedValue(true)
    const context = {
      frame: {
        attachmentState: { captureAttachments: () => [attachment] },
        codeCommentContexts: [],
        currentRuntimeTask: existing ? { deviceId: 'device', taskId: 'task' } : null,
        goalDraftActive: true,
        getInput: () => objective,
        inputScopeKey: 'draft',
        getInputRevisionForScope: () => 0,
        lifecycleStore: new RuntimeTaskLifecycleStore('goal-markup-test'),
        resetAttachments: vi.fn(),
        sendCurrentInput,
      },
      actions: { setPendingGoalState: vi.fn() },
      commands: {
        getDraftEditVersion: () => 0,
        getRuntimeModelFields: () => ({}),
        readCurrentPaneBusy: () => false,
        setError: vi.fn(),
        setGoalDraftActive: vi.fn(),
        clearCodeCommentsAfterCommit: vi.fn(),
        appendLocalUserMessage: vi.fn(),
        sendRuntimeMessage,
      },
      live: { mounted: false },
    } as unknown as Parameters<typeof createPaneSubmissionCommands>[0]
    expect(await createPaneSubmissionCommands(context).send()).toBe(true)
    const [message, options] = (existing ? sendRuntimeMessage : sendCurrentInput).mock.calls[0]!
    expect(existing ? message.content : message).toMatch(/36\.7%.*50\.4%.*Look here/)
    expect(options.initialGoal.objective).toBe(objective)
    const [image] = existing ? message.attachments : options.attachments
    if (existing) {
      expect(message.imageMarkupDraftText).toBe(objective)
      expect(image.image_markup_comments).toEqual(attachment.image_markup_comments)
    } else {
      expect(image).not.toHaveProperty('image_markup_comments')
    }
  }
)

test.each([true, false])(
  'sends the appshot group from a main pane image comment without deleting retained attachments: %s',
  async accepted => {
    const appshot: Attachment = {
      id: 10,
      filename: 'appshot.png',
      file_size: 10,
      mime_type: 'image/png',
      file_extension: '.png',
      created_at: '',
      status: 'ready',
      local_path: '/tmp/appshot.png',
      ui_group_id: 'appshot-main-pane',
      ui_group_role: 'primary',
      ui_kind: 'appshot',
    }
    const companion: Attachment = {
      ...appshot,
      id: 11,
      filename: 'appshot-context.txt',
      mime_type: 'text/plain',
      file_extension: '.txt',
      local_path: '/tmp/appshot-context.txt',
      ui_group_role: 'companion',
    }
    const newerDraft: Attachment = {
      ...appshot,
      id: -12,
      filename: 'newer-draft.png',
      local_path: '/tmp/newer-draft.png',
      ui_group_id: undefined,
      ui_group_role: undefined,
      ui_kind: undefined,
    }
    const submitted: Attachment = {
      ...appshot,
      id: -20,
      filename: 'appshot-comment.png',
      local_path: '/tmp/appshot-comment.png',
    }
    const remove = vi.fn().mockResolvedValue(undefined)
    const { result: attachments } = renderHook(() =>
      useWorkbenchAttachments({ scopeKey: 'main-appshot', deleteAttachment: remove })
    )
    act(() => {
      attachments.current.addExistingAttachment(appshot)
      attachments.current.addExistingAttachment(companion)
      attachments.current.addExistingAttachment(newerDraft)
    })
    const sendRuntimeMessage = vi.fn().mockResolvedValue({ accepted, queued: false })
    const sendCurrentInput = vi.fn()
    const resetDraftAttachments = vi.fn()
    const context = {
      frame: {
        attachmentState: {
          ...attachments.current,
          captureAttachments: attachments.current.captureAttachments,
          releaseAttachment: attachments.current.releaseAttachment,
        },
        codeCommentContexts: [],
        currentRuntimeTask: { deviceId: 'device', taskId: 'task' },
        goalDraftActive: false,
        getInput: () => '',
        inputScopeKey: 'main-appshot',
        getInputRevisionForScope: () => 0,
        lifecycleStore: new RuntimeTaskLifecycleStore('main-appshot'),
        resetAttachments: resetDraftAttachments,
        sendCurrentInput,
      },
      actions: { setPendingGoalState: vi.fn(), setDraftMessages: vi.fn() },
      commands: {
        getDraftEditVersion: () => 0,
        getRuntimeModelFields: () => ({}),
        readCurrentPaneBusy: () => false,
        setError: vi.fn(),
        setErrorForScope: vi.fn(),
        setGoalDraftActive: vi.fn(),
        clearCodeCommentsAfterCommit: vi.fn(),
        appendLocalUserMessage: vi.fn(),
        sendRuntimeMessage,
        retainRuntimeQueuedMessage: vi.fn(),
        setQueuedMessages: vi.fn(),
      },
      live: { mounted: false },
    } as unknown as Parameters<typeof createPaneSubmissionCommands>[0]

    await act(async () => {
      await expect(
        createPaneSubmissionCommands(context).send('Inspect the appshot', {
          standaloneAttachments: [submitted],
          draftAttachmentSourceId: appshot.id,
        })
      ).resolves.toBe(accepted)
    })

    const [queuedMessage] = sendRuntimeMessage.mock.calls[0]!
    expect(queuedMessage.content).toBe('Inspect the appshot')
    expect(queuedMessage.attachments.map((item: Attachment) => item.filename)).toEqual([
      'appshot-comment.png',
      'appshot-context.txt',
    ])
    expect(sendCurrentInput).not.toHaveBeenCalled()
    expect(resetDraftAttachments).not.toHaveBeenCalled()
    expect(attachments.current.attachments.map(item => item.filename)).toEqual([
      'appshot.png',
      'appshot-context.txt',
      'newer-draft.png',
    ])
    expect(remove).not.toHaveBeenCalled()
  }
)

test('strips revoked blob preview URLs when restoring attachments after a failed send', async () => {
  const imageAttachment: Attachment = {
    id: -1,
    filename: 'draft.png',
    file_size: 128,
    mime_type: 'image/png',
    file_extension: '.png',
    created_at: '',
    status: 'ready',
    local_path: '/tmp/draft.png',
    local_preview_url: 'blob:http://localhost/revoked-preview',
  }
  const mergeAttachmentsForScope = vi.fn()
  const resetAttachments = vi.fn()
  const context = {
    frame: {
      attachmentState: {
        captureAttachments: () => [imageAttachment],
      },
      projectChat: { mergeAttachmentsForScope },
      codeCommentContexts: [],
      currentRuntimeTask: null,
      goalDraftActive: false,
      getInput: () => 'hello',
      getInputForScope: () => '',
      inputScopeKey: 'draft-scope',
      getInputRevisionForScope: () => 0,
      lifecycleStore: new RuntimeTaskLifecycleStore('restore-attachment-preview-test'),
      resetAttachments,
      sendCurrentInput: vi.fn().mockResolvedValue(false),
    },
    actions: { setPendingGoalState: vi.fn() },
    commands: {
      getDraftEditVersion: () => 0,
      getRuntimeModelFields: () => ({}),
      readCurrentPaneBusy: () => false,
      setError: vi.fn(),
      setErrorForScope: vi.fn(),
      setGoalDraftActive: vi.fn(),
      setInput: vi.fn(),
      replaceInputForScope: vi.fn(),
      clearCodeCommentsAfterCommit: vi.fn(),
      appendLocalUserMessage: vi.fn(),
      sendRuntimeMessage: vi.fn(),
    },
    live: { mounted: true, inputRevision: 0, draftEditVersions: new Map() },
  } as unknown as Parameters<typeof createPaneSubmissionCommands>[0]

  await expect(createPaneSubmissionCommands(context).send()).resolves.toBe(false)
  expect(resetAttachments).toHaveBeenCalledOnce()
  expect(mergeAttachmentsForScope).toHaveBeenCalledWith('draft-scope', [
    { ...imageAttachment, local_preview_url: '/tmp/draft.png' },
  ])
})

test.for([
  { stage: 'creation', edited: false },
  { stage: 'delivery', edited: false },
  { stage: 'creation', edited: true },
  { stage: 'delivery', edited: true },
])(
  'recovers side-chat text and attachments after failed $stage (newer draft: $edited)',
  async ({ stage, edited }) => {
    const instanceId = 'side-chat-1'
    const image = attachment({ local_preview_url: 'blob:http://localhost/revoked-side-chat' })
    const { result } = renderHook(() => useWorkbenchAttachments({ scopeKey: instanceId }))
    act(() => result.current.addExistingAttachment(image))
    const resetAttachments = vi.fn(result.current.resetAttachments)
    const mergeAttachmentsForScope = vi.fn(result.current.mergeAttachmentsForScope)
    const response = Promise.withResolvers<false>()
    const context = temporarySendContext({
      instanceId,
      attachmentSelection: { ...result.current, resetAttachments, mergeAttachmentsForScope },
      sendRuntimePaneMessage: () => response.promise,
    })
    if (stage === 'creation') context.address = null
    context.createTask = () => response.promise
    context.conversationQueue = new RuntimeConversationQueue()
    const chat = bufferedSideChat(context, result.current.getSnapshot)
    const editor = chat.editor()
    const unmount = editor.subscribe(() => {})
    const question = 'side chat question'
    editor.setDraft(question)
    let pending: ReturnType<typeof editor.handleSubmit>
    await act(async () => {
      pending = editor.handleSubmit()
    })
    expect(chat.text()).toBe('')
    expect(result.current.attachments).toEqual([])
    const newer = attachment({ id: -2, filename: 'next.png', local_path: '/tmp/next.png' })
    if (edited) {
      editor.setDraft('Next question')
      act(() => result.current.addExistingAttachment(newer))
    }
    await act(async () => {
      response.resolve(false)
      await expect(pending).resolves.toBe(false)
    })
    expect(resetAttachments).toHaveBeenCalledOnce()
    const restored = { ...image, local_preview_url: image.local_path }
    expect(editor.preview(chat.input())).toBe(edited ? 'Next question' : question)
    unmount()
    expect(chat.text()).toBe(edited ? 'Next question' : question)
    expect(result.current.attachments).toEqual([edited ? newer : restored])
    if (edited) {
      expect(context.conversationQueue.getSnapshot()).toMatchObject([
        { status: 'failed', content: question, attachments: [restored] },
      ])
    } else {
      expect(mergeAttachmentsForScope).toHaveBeenCalledWith(instanceId, [restored])
      expect(context.conversationQueue.getSnapshot()).toEqual([])
    }
  }
)

test('preserves code and errorCode across rejected runtime create, send, and interrupt responses', async () => {
  const readyModel: UnifiedModel = {
    name: 'gpt-5.6-luna',
    displayName: 'GPT-5.6 Luna',
    type: 'runtime',
    provider: 'openai',
    localModelId: 'gpt-5.6-luna',
    runtime: 'codex',
  }
  const createRuntimeTask = vi.fn().mockResolvedValue({
    accepted: false,
    error: 'storage write failed',
    errorCode: 'runtime_task_save_failed',
  })
  const localDevice = {
    ...device('local-device', 'local'),
    executor_version: WEWORK_MIN_EXECUTOR_VERSION,
  }
  const { address, store, send, interruptAndSend, prepare, messaging } = messagingFixture(
    { models: [readyModel], isSelectionReady: true },
    {
      selectionResolved: true,
      selectionReady: true,
      selectedModel: readyModel,
      activeModel: readyModel,
    },
    {
      devices: [localDevice],
      standaloneDeviceId: 'local-device',
      standaloneWorkspacePath: '/tmp/standalone',
    }
  )
  prepare.mockResolvedValue(true)
  // Verify sendRuntimePaneMessage preserves errorCode when accepted=false.
  send.mockResolvedValueOnce({
    accepted: false,
    error: 'save failed',
    errorCode: 'runtime_task_save_failed',
  })
  const sendError = vi.fn()
  await expect(
    messaging.sendRuntimePaneMessage({ address, message: 'Follow up' }, { onError: sendError })
  ).resolves.toBe(false)
  expect(sendError).toHaveBeenCalledWith(i18n.t('operation_errors.storage'))

  // Verify interruptAndSendRuntimePaneMessage preserves code when accepted=false.
  interruptAndSend.mockResolvedValueOnce({
    accepted: false,
    error: 'missing ref',
    code: 'worktree_ref_not_found',
  })
  const interruptError = vi.fn()
  await expect(
    messaging.interruptAndSendRuntimePaneMessage(
      { address, message: 'Interrupt now' },
      { onError: interruptError }
    )
  ).resolves.toBe(false)
  expect(interruptError).toHaveBeenCalledWith(i18n.t('operation_errors.worktree_ref'))

  // Verify createRuntimeTask (via sendCurrentInput) preserves errorCode when accepted=false.
  type Options = Parameters<typeof useWorkbenchRuntimeMessaging>[0]
  const createStore = new RuntimeTaskLifecycleStore('create-rejection-code-test')
  const { result: createHook } = renderHook(() =>
    useWorkbenchRuntimeMessaging({
      state: {
        ...initialWorkbenchState,
        devices: [localDevice],
        standaloneDeviceId: 'local-device',
        standaloneWorkspacePath: '/tmp/standalone',
      },
      dispatch: vi.fn(),
      executorClient: {
        runtime: {
          createRuntimeTask,
          prepareRuntimeModel: vi.fn().mockResolvedValue(true),
        },
      } as unknown as Options['executorClient'],
      services: { taskApi: {} } as unknown as Options['services'],
      runtimeTasks: {
        openRuntimeTaskView: vi.fn(),
        isCurrentRuntimeTask: () => false,
        clearCurrentRuntimeTaskView: vi.fn(),
      } as unknown as Options['runtimeTasks'],
      lifecycleStore: createStore,
      projectExecutionMode: 'default',
      projectWorktreeBranch: null,
      isOptionsLocked: false,
      attachmentSelection: { attachments: [], resetAttachments: vi.fn() },
      modelSelection: {
        models: [readyModel],
        selectedModel: readyModel,
        selectedModelOptions: {},
        isSelectionReady: true,
      },
      resolveRuntimeTaskModelSelection: () => ({
        selectionResolved: true,
        selectionReady: true,
        taskSelection: null,
        selectedModel: readyModel,
        activeModel: readyModel,
        selectedModelOptions: {},
      }),
      skillSelection: { selectedSkills: [] },
      refreshWorkLists: vi.fn().mockResolvedValue(undefined),
    })
  )
  const createError = vi.fn()
  await expect(
    createHook.current.sendCurrentInput('Start new task', {
      forceNewTask: true,
      onError: createError,
    })
  ).resolves.toBe(false)
  expect(createRuntimeTask).toHaveBeenCalledOnce()
  expect(createError).toHaveBeenCalledWith(i18n.t('operation_errors.storage'))
  store.remove(address)
})

function messagingFixture(
  modelState: {
    models?: UnifiedModel[]
    isSelectionReady?: boolean
    isConfiguredModelUnavailable?: boolean
  } = {},
  taskSelectionState: Partial<RuntimeTaskModelSelectionControls> = {},
  stateOverrides: Partial<typeof initialWorkbenchState> = {},
  uploadLocalAttachmentToCloud?: (file: Attachment) => Promise<Attachment>
) {
  const address = { deviceId: 'cancel-device', taskId: 'cancel-task' }
  const store = new RuntimeTaskLifecycleStore('messaging-cancellation-test')
  store.syncRuntimeTask(address, {
    taskId: address.taskId,
    title: 'Cancellation test',
    runtime: 'codex',
    running: true,
    continuable: true,
  })
  const cancel = vi.fn().mockResolvedValue({ accepted: true })
  const send = vi.fn().mockResolvedValue({ accepted: true })
  const interruptAndSend = vi.fn().mockResolvedValue({ accepted: true })
  const compact = vi.fn().mockResolvedValue({ accepted: true })
  const prepare = vi.fn().mockResolvedValue(false)
  const createRuntimeTask = vi.fn().mockResolvedValue({ accepted: true })
  const listRuntimeWork = vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 })
  const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  type Options = Parameters<typeof useWorkbenchRuntimeMessaging>[0]
  const options: Options = {
    state: { ...initialWorkbenchState, currentRuntimeTask: address, ...stateOverrides },
    dispatch: vi.fn(),
    executorClient: {
      runtime: {
        cancelRuntimeTask: cancel,
        sendRuntimeMessage: send,
        interruptAndSendRuntimeMessage: interruptAndSend,
        compactRuntimeTask: compact,
        prepareRuntimeModel: prepare,
        createRuntimeTask,
        listRuntimeWork,
      },
    } as unknown as Options['executorClient'],
    services: {
      taskApi: {},
      attachmentApi: { uploadLocalAttachmentToCloud },
    } as unknown as Options['services'],
    runtimeTasks: { isCurrentRuntimeTask: () => false } as Options['runtimeTasks'],
    lifecycleStore: store,
    projectExecutionMode: 'default',
    projectWorktreeBranch: null,
    isOptionsLocked: false,
    attachmentSelection: { attachments: [], resetAttachments: vi.fn() },
    modelSelection: { models: [], selectedModel: null, selectedModelOptions: {}, ...modelState },
    resolveRuntimeTaskModelSelection: () => ({
      selectionResolved: false,
      selectionReady: false,
      taskSelection: null,
      selectedModel: null,
      activeModel: null,
      selectedModelOptions: {},
      ...taskSelectionState,
    }),
    skillSelection: { selectedSkills: [] },
    refreshWorkLists: refresh,
  }
  const { result } = renderHook(() => useWorkbenchRuntimeMessaging(options))
  return {
    address,
    store,
    cancel,
    compact,
    interruptAndSend,
    prepare,
    createRuntimeTask,
    listRuntimeWork,
    refresh,
    send,
    messaging: result.current,
  }
}

test('a temporary send follows an already synced prompt only on local acceptance', async () => {
  const { address, store, send, messaging, prepare } = messagingFixture()
  const context = temporarySendContext({
    instanceId: 'receipt-order',
    sendRuntimePaneMessage: messaging.sendRuntimePaneMessage,
  })
  const follow = vi.fn()
  context.sessionCommands.followSentMessage = follow
  const message: RuntimePaneQueuedMessage = {
    id: 'local-send',
    content: 'Continue',
    status: 'sending',
    createdAt: '',
    modelId: 'test-model',
  }
  const submit = (interrupt = false) =>
    sendTemporaryConversationMessage(
      {
        ...context,
        address,
        nativeConversation: true,
        lifecycleStore: store,
        interruptAndSendRuntimePaneMessage: messaging.interruptAndSendRuntimePaneMessage,
        failureText: 'failed',
      },
      message,
      interrupt
    )
  try {
    send.mockResolvedValueOnce({ accepted: false, code: 'cancelled' })
    await submit()
    send.mockResolvedValueOnce({ accepted: true, status: 'queued' })
    await submit()
    send.mockResolvedValueOnce({ accepted: true, guided: true })
    await submit()
    expect(follow).not.toHaveBeenCalled()
    expect(getRuntimeConversationTurns(address)).toHaveLength(0)
    send.mockImplementationOnce(async () => {
      reconcileRuntimeConversationSnapshot(address, [
        {
          id: 'reply',
          status: 'done',
          clientUserMessageId: message.id,
          items: [
            {
              id: message.id,
              type: 'user_message',
              message: { ...message, role: 'user', status: 'done' },
            },
            { id: 'answer', type: 'assistant_text', content: 'Reply', createdAt: '' },
          ],
        },
      ])
      expect(follow).not.toHaveBeenCalled()
      return { accepted: true, taskId: address.taskId }
    })
    await submit()
    expect(follow).toHaveBeenCalledExactlyOnceWith(message.id)
    expect(getRuntimeConversationTurns(address)).toHaveLength(1)
    send.mockResolvedValueOnce({ accepted: true, replayed: true })
    await submit()
    expect(follow).toHaveBeenCalledTimes(1)
    message.id = 'interrupted'
    await expect(submit(true)).resolves.toMatchObject({ sent: false })
    expect(follow).toHaveBeenCalledTimes(1)
    prepare.mockResolvedValueOnce(true)
    await expect(submit(true)).resolves.toMatchObject({ sent: true })
    expect(follow).toHaveBeenLastCalledWith(message.id)
  } finally {
    store.remove(address)
    clearRuntimeConversationCacheForTests()
  }
})

test('pairs model preparation cancellation with the new conversation submission', async () => {
  const { messaging, prepare } = messagingFixture(
    {},
    {},
    {
      devices: [
        {
          ...device('local-device', 'local'),
          executor_version: WEWORK_MIN_EXECUTOR_VERSION,
        },
      ],
      standaloneDeviceId: 'local-device',
    }
  )
  const launchEvents: { name: string; properties: object }[] = []
  const unsubscribeFailure = subscribeBusinessEvents(() => {
    throw new Error('Telemetry unavailable')
  })
  const unsubscribeCapture = subscribeBusinessEvents(({ name, properties }) => {
    if (name.startsWith('conversation_')) {
      launchEvents.push({ name, properties: sanitizeAnalyticsProperties(name, properties) })
    }
  })
  try {
    expect(await messaging.sendCurrentInput('', { forceNewTask: true })).toBe(false)
    expect(await messaging.sendCurrentInput('Start a new task', { forceNewTask: true })).toBe(false)
    expect(prepare).toHaveBeenCalledOnce()

    expect(launchEvents.map(({ name }) => name)).toEqual([
      'conversation_submit_requested',
      'conversation_launch_failed',
    ])
    const [submitted, failed] = launchEvents.map(({ properties }) => properties)
    expect(submitted).toEqual({
      entry_point: 'composer',
      launch_id: expect.any(String),
      execution_target: 'local',
      mode: 'default',
      surface: 'main',
      has_attachments: false,
    })
    expect(failed).toEqual({ ...submitted, failure_stage: 'model_cancelled' })
  } finally {
    unsubscribeCapture()
    unsubscribeFailure()
  }
})

test('checks new conversation targets according to their submission entry point', async () => {
  const { messaging, prepare } = messagingFixture()
  const stages: string[] = []
  const unsubscribe = subscribeBusinessEvents(event => {
    if (event.name === 'conversation_launch_failed') stages.push(event.properties.failure_stage)
  })
  try {
    const project = { id: 41, name: 'Project without a workspace' }
    expect(await messaging.sendCurrentInput('Main', { forceNewTask: true })).toBe(false)
    expect(await messaging.createProjectRuntimeTask('Project', { project })).toBe(false)
    expect(prepare).not.toHaveBeenCalled()
    expect(stages).toEqual(['device_unavailable', 'workspace'])

    expect(
      await messaging.createProjectRuntimeTask('Bound project', {
        project,
        taskRequest: {
          schemaVersion: 2,
          runtime: 'codex',
          message: 'Bound project',
          deviceId: 'unlisted-device',
          workspacePath: '/work/project',
        },
      })
    ).toBe(false)
    expect(
      await messaging.createEphemeralRuntimeTask('Side chat', {
        source: {
          deviceId: 'unlisted-device',
          taskId: 'running-task',
          threadId: 'runtime-thread',
          workspacePath: '/work/source',
        },
      })
    ).toBe(false)
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(stages).toEqual([
      'device_unavailable',
      'workspace',
      'model_cancelled',
      'model_cancelled',
    ])
  } finally {
    unsubscribe()
  }
})

test('keeps a remote runner when the local catalog has only a same-name model on another tool', async () => {
  const { messaging, prepare } = messagingFixture({
    models: [{ name: 'shared', type: 'runtime', runtime: { family: 'claude_code' } }],
  })
  await messaging.createProjectRuntimeTask('Review', {
    project: null,
    taskRequest: {
      schemaVersion: 2,
      message: 'Review',
      deviceId: 'remote-device',
      workspacePath: '/work/project',
    },
    executionModel: {
      modelId: 'shared',
      modelType: 'runtime',
      modelOptions: { runnerModelRuntime: 'codex' },
    },
  })
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: 'remote-device', runtime: 'codex', modelId: 'shared' })
  )
})

test('infers acp runtime for project task creation when an Antigravity model is absent from the local catalog', async () => {
  const { messaging, prepare } = messagingFixture()
  await messaging.createProjectRuntimeTask('Use Antigravity on target device', {
    project: null,
    taskRequest: {
      schemaVersion: 2,
      message: 'Use Antigravity on target device',
      deviceId: 'remote-device',
      workspacePath: '/work/project',
    },
    executionModel: {
      modelId: 'acp:["antigravity","gemini-4-hydrogen-thinking-high"]',
      modelType: 'runtime',
      modelOptions: {
        providerInstanceId: 'antigravity',
        nativeModelId: 'gemini-4-hydrogen-thinking-high',
      },
    },
  })
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      deviceId: 'remote-device',
      runtime: 'acp',
      modelId: 'acp:["antigravity","gemini-4-hydrogen-thinking-high"]',
    })
  )
})

function cacheAsyncQuestion(
  address: RuntimeTaskAddress,
  payload: { interactionStatus?: 'cancelled'; expiresAtUnixMs?: number } = {}
) {
  reconcileRuntimeConversationSnapshot(address, [
    {
      id: 'async-turn',
      status: 'done',
      items: [
        {
          id: 'async-question',
          type: 'block',
          block: {
            id: 'async-question',
            type: 'tool',
            toolName: 'request_user_input',
            status: 'done',
            createdAt: 1,
            renderPayload: {
              kind: 'request_user_input',
              delivery: 'async',
              itemId: 'async-question',
              questions: [{ id: 'audience', question: 'Audience?' }],
              ...payload,
            },
          },
        },
      ],
    },
  ])
}

test('prepares cloud question files per answer without changing original drafts or skipped answers', async () => {
  const file = {
    id: -7,
    filename: 'brief.txt',
    local_path: '/tmp/brief.txt',
    status: 'ready',
  } as Attachment
  const response = {
    requestId: 12,
    answers: { details: { answers: ['Review'], attachments: [file] }, skipped: { answers: [] } },
  }
  const upload = vi.fn().mockResolvedValue({ ...file, id: 42 })
  const prepared = await prepareRuntimeQuestionResponse(
    response,
    'cloud',
    [{ device_id: 'cloud', device_type: 'cloud' }] as DeviceInfo[],
    upload
  )
  expect(prepared.answers.details).toEqual({
    answers: ['Review'],
    attachments: [expect.objectContaining({ id: 42 })],
  })
  expect(prepared.answers.details.attachments![0]).not.toHaveProperty('local_path')
  expect(prepared.answers.skipped).toEqual({ answers: [] })
  expect(response.answers.details.attachments[0]).toBe(file)
  expect(upload).toHaveBeenCalledOnce()
})

test('routes files nested in native question answers through ordinary attachment transport', async () => {
  const { address, store, send, messaging } = messagingFixture()
  const attachment = {
    id: -1,
    filename: 'brief.txt',
    local_path: '/tmp/brief.txt',
    status: 'ready',
  } as Attachment
  const response = {
    requestId: 2,
    answers: { details: { answers: ['Review'], attachments: [attachment] } },
  }
  try {
    await expect(
      messaging.sendRuntimePaneMessage({
        address,
        message: 'Review',
        requestUserInputResponse: response,
      })
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ requestUserInputResponse: response, attachments: [attachment] })
    )
  } finally {
    store.remove(address)
  }
})

test.each([false, true])(
  'preserves mixed local and cloud files in separate question answers (pending=%s)',
  async pending => {
    const { createPreparingAttachment } = await import('@/lib/runtime-attachments')
    const { address, store, send, messaging } = messagingFixture()
    const remote = attachment({ id: 42, filename: 'cloud.png', local_path: undefined })
    const local = attachment({ id: -7, filename: 'local.txt', local_path: '/tmp/local.txt' })
    let finish!: (value: Attachment) => void
    const cloudFile = pending
      ? createPreparingAttachment(
          new File(['cloud bytes'], 'cloud.png'),
          new Promise(resolve => {
            finish = resolve
          })
        )
      : remote
    const response = {
      requestId: 2,
      answers: {
        remote: { answers: ['Cloud'], attachments: [cloudFile] },
        local: { answers: ['Local'], attachments: [local] },
      },
    }
    try {
      const sending = messaging.sendRuntimePaneMessage({
        address,
        message: 'Review both files',
        requestUserInputResponse: response,
      })
      if (pending) {
        await Promise.resolve()
        expect(send).not.toHaveBeenCalled()
        finish(remote)
      }
      await expect(sending).resolves.toBe(true)
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          requestUserInputResponse: {
            ...response,
            answers: {
              remote: { answers: ['Cloud'], attachments: [remote] },
              local: { answers: ['Local'], attachments: [local] },
            },
          },
          attachmentIds: [42],
          attachments: [local],
        })
      )
    } finally {
      store.remove(address)
    }
  }
)

test('compaction renders only its native turn and remains active after an early RPC response', async () => {
  const { address, store, compact, messaging } = messagingFixture()
  let finish!: (value: { accepted: boolean }) => void
  compact.mockReturnValue(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const sending = messaging.compactRuntimePaneTask({
    ...address,
    runtimeHandle: { modelSelection: { modelName: 'test-model' } },
  })
  try {
    await waitFor(() => expect(compact).toHaveBeenCalledOnce())
    expect(getRuntimeConversationTurns(address)).toEqual([])
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onRuntimeTurnUpdated: payload => {
        if (payload.task) store.syncRuntimeTask(address, payload.task)
      },
      onMessageAction: action => applyRuntimeConversationAction(address, action),
    })
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'started',
      turnId: 'native-compact',
      task: {
        taskId: address.taskId,
        title: 'Compaction',
        workspacePath: '/workspace',
        runtime: 'codex',
        running: true,
        executionState: {
          revision: '2',
          phase: 'running',
          turnId: 'native-compact',
          latestTurnId: 'native-compact',
          outcome: null,
        },
      },
    })
    handlers.onBlockCreated?.({
      ...address,
      subtaskId: 'native-compact',
      block: {
        id: 'native-item',
        type: 'tool',
        tool_name: 'context_compaction',
        status: 'pending',
      },
    })
    finish({ accepted: true })
    await expect(sending).resolves.toBe(true)
    expect(store.getTask(address)?.execution.running).toBe(true)
    expect(getRuntimeConversationTurns(address)).toHaveLength(1)
    expect(getRuntimeConversationTurns(address)[0]).toMatchObject({
      id: 'native-compact',
      status: 'streaming',
      items: [{ id: 'native-item', block: { toolName: 'context_compaction', status: 'pending' } }],
    })
  } finally {
    finish({ accepted: true })
    await sending
    store.remove(address)
    clearRuntimeConversationCacheForTests()
  }
})

test.each(['accepted', 'queued'] as const)(
  'reports an %s send before unrelated work-list refresh completes',
  async status => {
    const { address, store, send, refresh, messaging } = messagingFixture()
    let finishRefresh!: () => void
    refresh.mockImplementationOnce(() => new Promise<void>(resolve => (finishRefresh = resolve)))
    send.mockResolvedValueOnce({ accepted: true, status })
    const queued = vi.fn()
    let delivered = false
    const sending = messaging
      .sendRuntimePaneMessage(
        {
          address,
          message: 'Continue',
          modelId: 'test-model',
          queueIfBusy: true,
          clientUserMessageId: 'durable-follow-up',
        },
        { onQueued: queued }
      )
      .then(accepted => {
        delivered = accepted
      })
    try {
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
      await waitFor(() => expect(delivered).toBe(true))
      expect(send).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          address,
          message: 'Continue',
          queueIfBusy: true,
          clientUserMessageId: 'durable-follow-up',
        })
      )
      expect(queued).toHaveBeenCalledTimes(status === 'queued' ? 1 : 0)
    } finally {
      finishRefresh()
      await sending
      store.remove(address)
    }
  }
)

describe('runtime pane cancellation', () => {
  test.each([
    'accepted',
    'cleanup-pending',
    'refresh-failed',
    'rejected',
    'transport-failed',
  ] as const)('returns the executor cancellation outcome when %s', async outcome => {
    const { address, store, cancel, refresh, messaging } = messagingFixture()
    const onError = vi.fn()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pending = outcome === 'cleanup-pending'
    const accepted = pending || outcome === 'accepted' || outcome === 'refresh-failed'
    if (pending) cancel.mockResolvedValue({ accepted: true, cleanupPending: true })
    if (outcome === 'refresh-failed') refresh.mockRejectedValue(new Error('Refresh unavailable'))
    if (outcome === 'rejected') {
      cancel.mockResolvedValue({ accepted: false, error: 'Cancellation rejected' })
    }
    if (outcome === 'transport-failed') cancel.mockRejectedValue(new Error('Transport unavailable'))

    try {
      await expect(messaging.cancelRuntimePaneTask(address, { onError })).resolves.toBe(accepted)
      expect(cancel).toHaveBeenCalledWith(address)
      expect(store.getTask(address)?.execution.phase).toBe(accepted ? 'stopping' : 'running')
      expect(refresh).toHaveBeenCalledTimes(accepted ? 1 : 0)
      expect(onError).toHaveBeenCalledTimes(accepted && !pending ? 0 : 1)
      if (pending)
        expect(onError).toHaveBeenCalledWith(i18n.t('operation_errors.stop_cleanup_pending'))
      expect(warning).toHaveBeenCalledTimes(outcome === 'refresh-failed' ? 1 : 0)
    } finally {
      warning.mockRestore()
      store.remove(address)
    }
  })

  test('does not let a late cancelled send clear a newer send', async () => {
    const { address, store, send, messaging } = messagingFixture()
    const responses: Array<(value: { accepted: boolean; taskId: string; code?: string }) => void> =
      []
    send.mockImplementation(
      () =>
        new Promise(resolve => {
          responses.push(resolve)
        })
    )
    const firstMessage = {
      id: 'cancelled-before-dispatch',
      role: 'user' as const,
      content: 'Old prompt',
      status: 'done' as const,
    }
    const replacementMessage = {
      id: 'replacement-prompt',
      role: 'user' as const,
      content: 'Replacement prompt',
      status: 'done' as const,
    }
    let firstSending: Promise<boolean> | null = null
    let replacementSending: Promise<boolean> | null = null
    try {
      firstSending = messaging.sendRuntimePaneMessage(
        {
          address,
          message: firstMessage.content,
          clientUserMessageId: firstMessage.id,
          modelId: 'test-model',
        },
        { optimisticUserMessage: firstMessage }
      )
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      await messaging.cancelRuntimePaneTask(address, {
        pendingClientUserMessageId: firstMessage.id,
      })

      replacementSending = messaging.sendRuntimePaneMessage(
        {
          address,
          message: replacementMessage.content,
          clientUserMessageId: replacementMessage.id,
          modelId: 'test-model',
        },
        { optimisticUserMessage: replacementMessage }
      )
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      expect(store.getTask(address)?.execution.phase).toBe('starting')

      responses[0]({ accepted: false, code: 'cancelled', taskId: address.taskId })
      await expect(firstSending).resolves.toBe(true)

      expect(store.getTask(address)?.execution.phase).toBe('starting')
      expect(getRuntimeConversationTurns(address)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ clientUserMessageId: replacementMessage.id }),
        ])
      )

      responses[1]({ accepted: true, taskId: address.taskId })
      await expect(replacementSending).resolves.toBe(true)
    } finally {
      responses[0]?.({ accepted: false, code: 'cancelled', taskId: address.taskId })
      responses[1]?.({ accepted: true, taskId: address.taskId })
      await Promise.allSettled([
        firstSending ?? Promise.resolve(false),
        replacementSending ?? Promise.resolve(false),
      ])
      store.remove(address)
      clearRuntimeConversationCacheForTests()
    }
  })
})

describe.each([{ isSelectionReady: false }, { isConfiguredModelUnavailable: true }])(
  'runtime question responses with unavailable composer model %j',
  modelState => {
    test.each([true, false])(
      'preserves native acceptance for an async reply while composer discovery is unavailable (accepted=%s)',
      async accepted => {
        const { address, store, send, messaging } = messagingFixture(modelState)
        send.mockResolvedValue({
          accepted,
          code: accepted ? undefined : 'missing_request_user_input',
        })
        cacheAsyncQuestion(address)
        const onError = vi.fn()
        const destination = {
          ...address,
          runtimeHandle: { modelSelection: { modelName: 'task-model' } },
        }
        try {
          await expect(
            messaging.sendRuntimePaneMessage(
              { address: destination, message: 'owner' },
              { onError }
            )
          ).resolves.toBe(accepted)
          expect(send).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              address: destination,
              message: 'owner',
              modelId: 'task-model',
              modelSelection: { modelName: 'task-model', modelType: null, options: {} },
            })
          )
          if (accepted) expect(onError).not.toHaveBeenCalled()
          else expect(onError).toHaveBeenCalledWith(i18n.t('operation_errors.question_expired'))
        } finally {
          store.remove(address)
          clearRuntimeConversationCacheForTests()
        }
      }
    )

    test.each(['expired', 'cancelled', 'another-task'] as const)(
      'does not treat a question from %s as a current async reply',
      async scope => {
        const { address, store, send, messaging } = messagingFixture(modelState)
        cacheAsyncQuestion(
          scope === 'another-task' ? { ...address, taskId: 'other-task' } : address,
          scope === 'expired'
            ? { expiresAtUnixMs: 1 }
            : scope === 'cancelled'
              ? { interactionStatus: 'cancelled' }
              : {}
        )
        const onError = vi.fn()
        try {
          expect(
            await messaging.sendRuntimePaneMessage({ address, message: 'Continue' }, { onError })
          ).toBe(false)
          expect(send).not.toHaveBeenCalled()
          expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
        } finally {
          store.remove(address)
          clearRuntimeConversationCacheForTests()
        }
      }
    )

    test.each(['requestUserInputResponse', 'request_user_input_response'] as const)(
      'delivers %s to the existing runtime request without resolving a model',
      async field => {
        const { address, store, send, messaging } = messagingFixture(modelState)
        const onError = vi.fn()
        const response = {
          requestId: 2,
          itemId: 'mcp_server_elicitation',
          interactionScope: 'running-turn',
          answers: { audience: { answers: ['owner'] } },
        }
        const request = { address, message: 'owner', [field]: response }
        try {
          await expect(messaging.sendRuntimePaneMessage(request, { onError })).resolves.toBe(true)
          expect(send).toHaveBeenCalledExactlyOnceWith(request)
          expect(onError).not.toHaveBeenCalled()
          expect(store.getTask(address)?.execution.phase).toBe('running')
        } finally {
          store.remove(address)
        }
      }
    )

    test('still blocks an ordinary message until its model is available', async () => {
      const { address, store, send, messaging } = messagingFixture(modelState)
      const onError = vi.fn()
      try {
        await expect(
          messaging.sendRuntimePaneMessage({ address, message: 'Continue' }, { onError })
        ).resolves.toBe(false)
        expect(send).not.toHaveBeenCalled()
        expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
      } finally {
        store.remove(address)
      }
    })

    test('allows a send when the destination task has a ready pane selection', async () => {
      const { address, store, send, messaging } = messagingFixture(modelState, {
        selectionResolved: true,
        selectionReady: true,
      })
      const onError = vi.fn()
      try {
        await expect(
          messaging.sendRuntimePaneMessage(
            { address, message: 'Continue', modelId: 'replacement-model' },
            { onError }
          )
        ).resolves.toBe(true)
        expect(send).toHaveBeenCalledOnce()
        expect(onError).not.toHaveBeenCalled()
      } finally {
        store.remove(address)
      }
    })
  }
)

test('prepares a model-less send with the ready pane selection', async () => {
  const replacement = {
    name: 'replacement-model',
    type: 'runtime' as const,
    provider: 'local' as const,
  }
  const { address, store, send, messaging } = messagingFixture(
    { isSelectionReady: false, isConfiguredModelUnavailable: true },
    {
      selectionResolved: true,
      selectionReady: true,
      selectedModel: replacement,
      activeModel: replacement,
      selectedModelOptions: { collaborationMode: 'plan' },
    }
  )
  const onError = vi.fn()
  try {
    await expect(
      messaging.sendRuntimePaneMessage({ address, message: 'Continue' }, { onError })
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0]).toMatchObject({
      modelId: 'replacement-model',
      modelType: 'runtime',
      modelOptions: expect.objectContaining({ collaborationMode: 'plan' }),
    })
    expect(onError).not.toHaveBeenCalled()
  } finally {
    store.remove(address)
  }
})

test('keeps explicit request options over the ready pane selection options', async () => {
  const replacement = {
    name: 'replacement-model',
    type: 'runtime' as const,
    provider: 'local' as const,
  }
  const { address, store, send, messaging } = messagingFixture(
    { isSelectionReady: false, isConfiguredModelUnavailable: true },
    {
      selectionResolved: true,
      selectionReady: true,
      selectedModel: replacement,
      activeModel: replacement,
      selectedModelOptions: { collaborationMode: 'default' },
    }
  )
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelOptions: { collaborationMode: 'plan' } },
        { onError: vi.fn() }
      )
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0]).toMatchObject({
      modelId: 'replacement-model',
      modelOptions: expect.objectContaining({ collaborationMode: 'plan' }),
    })
  } finally {
    store.remove(address)
  }
})

test('promotes an explicit request collaboration_mode alias over the task default', async () => {
  const replacement = {
    name: 'replacement-model',
    type: 'runtime' as const,
    provider: 'local' as const,
  }
  const { address, store, send, messaging } = messagingFixture(
    { isSelectionReady: false, isConfiguredModelUnavailable: true },
    {
      selectionResolved: true,
      selectionReady: true,
      selectedModel: replacement,
      activeModel: replacement,
      selectedModelOptions: { collaborationMode: 'default' },
    }
  )
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelOptions: { collaboration_mode: 'plan' } },
        { onError: vi.fn() }
      )
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0]).toMatchObject({
      modelId: 'replacement-model',
      modelOptions: expect.objectContaining({
        collaboration_mode: 'plan',
        collaborationMode: 'plan',
      }),
    })
  } finally {
    store.remove(address)
  }
})

test('checks the handoff target when the original Antigravity billing model is unavailable', async () => {
  const model = { name: 'target', type: 'runtime' as const, provider: 'local' as const }
  const { address, store, messaging, send } = messagingFixture(
    {
      models: [
        model,
        { ...model, name: 'disabled', compatibilityDisabled: true },
        { ...model, runtime: { family: 'claude_code' }, compatibilityDisabled: true },
      ],
    },
    { selectionResolved: true, billingModelUnavailable: true }
  )
  const input = {
    address: {
      ...address,
      runtime: 'acp' as const,
      runtimeHandle: { providerInstanceId: 'antigravity' },
    },
    message: 'Continue',
  }
  const handoff = (modelName: string) => ({
    ...input,
    handoffTarget: {
      runtime: 'codex' as const,
      modelSelection: { modelName, modelType: model.type, options: {} },
    },
  })
  try {
    expect(await messaging.sendRuntimePaneMessage(input)).toBe(false)
    expect(await messaging.sendRuntimePaneMessage(handoff('disabled'))).toBe(false)
    expect(
      await messaging.sendRuntimePaneMessage({
        ...input,
        handoffTarget: {
          runtime: 'claude_code',
          modelSelection: {
            modelName: model.name,
            modelType: model.type,
            options: { runnerModelRuntime: 'claude_code' },
          },
        },
      })
    ).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(await messaging.sendRuntimePaneMessage(handoff('target'))).toBe(true)
    expect(send.mock.calls[0][0].handoffTarget).toEqual(handoff('target').handoffTarget)
  } finally {
    store.remove(address)
  }
})

test('blocks a current-task send whose resolved model is compatibility-disabled', async () => {
  const disabled = {
    name: 'disabled-model',
    type: 'runtime' as const,
    provider: 'local' as const,
    compatibilityDisabled: true,
  }
  const { address, store, send, messaging } = messagingFixture(
    { models: [disabled] },
    {
      selectionResolved: true,
      selectionReady: false,
      selectedModel: disabled,
      activeModel: disabled,
    }
  )
  const onError = vi.fn()
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelId: 'disabled-model' },
        { onError }
      )
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
  } finally {
    store.remove(address)
  }
})

test('keeps a current-task send with a stale catalog model sendable', async () => {
  const missing = {
    name: 'missing-model',
    type: 'runtime' as const,
    provider: 'local' as const,
  }
  const { address, store, send, messaging } = messagingFixture(
    { models: [] },
    {
      selectionResolved: true,
      selectionReady: false,
      selectedModel: missing,
      activeModel: missing,
    }
  )
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelId: 'missing-model' },
        { onError: vi.fn() }
      )
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledOnce()
  } finally {
    store.remove(address)
  }
})

test.each([
  { label: 'catalog-backed public replacement', includeInProviderCatalog: true },
  { label: 'independent-catalog replacement', includeInProviderCatalog: false },
])(
  'allows a current-task send carrying an explicit $label when the saved task model is unavailable',
  async ({ includeInProviderCatalog }) => {
    const unavailableLocal = {
      name: 'gpt-5.4',
      type: 'runtime' as const,
      provider: 'local' as const,
      compatibilityDisabled: true,
    }
    const cloudReplacement = {
      name: 'Huoshan-DS-V4.1-Flash',
      type: 'public' as const,
      provider: 'cloud' as const,
      namespace: 'default',
      resourceUserId: 0,
    }
    const { address, store, send, interruptAndSend, prepare, messaging } = messagingFixture(
      {
        models: includeInProviderCatalog
          ? [unavailableLocal, cloudReplacement]
          : [unavailableLocal],
        isSelectionReady: false,
        isConfiguredModelUnavailable: true,
      },
      {
        selectionResolved: true,
        selectionReady: false,
        taskSelection: { modelName: 'gpt-5.4', modelType: 'runtime', options: {} },
        selectedModel: unavailableLocal,
        activeModel: unavailableLocal,
      }
    )
    prepare.mockResolvedValue(true)
    const onError = vi.fn()
    const request = {
      address,
      message: 'Continue with Huoshan',
      modelId: 'Huoshan-DS-V4.1-Flash',
      modelType: 'public' as const,
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    try {
      await expect(messaging.sendRuntimePaneMessage(request, { onError })).resolves.toBe(true)
      expect(send).toHaveBeenCalledOnce()
      expect(send.mock.calls[0][0]).toMatchObject({
        modelId: 'Huoshan-DS-V4.1-Flash',
        modelType: 'public',
      })

      await expect(
        messaging.interruptAndSendRuntimePaneMessage(request, { onError })
      ).resolves.toBe(true)
      expect(interruptAndSend).toHaveBeenCalledOnce()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      store.remove(address)
    }
  }
)

test('blocks a current-task send that repeats the unavailable saved task model', async () => {
  const cloudReplacement = {
    name: 'Huoshan-DS-V4.1-Flash',
    type: 'public' as const,
    provider: 'cloud' as const,
  }
  const savedUnavailable = {
    name: 'gpt-5.4',
    type: 'runtime' as const,
    provider: 'local' as const,
  }
  const { address, store, send, messaging } = messagingFixture(
    {
      models: [cloudReplacement],
      isSelectionReady: false,
      isConfiguredModelUnavailable: true,
    },
    {
      selectionResolved: true,
      selectionReady: false,
      taskSelection: { modelName: 'gpt-5.4', modelType: 'runtime', options: {} },
      selectedModel: savedUnavailable,
      activeModel: savedUnavailable,
    }
  )
  const onError = vi.fn()
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelId: 'gpt-5.4', modelType: 'runtime' },
        { onError }
      )
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
  } finally {
    store.remove(address)
  }
})

test.each([
  {
    label: 'different provider across keys',
    taskOptions: { codexProviderId: 'provider-a' },
    requestOptions: { runnerModelProvider: 'provider-b' },
    expected: true,
  },
  {
    label: 'same provider across keys',
    taskOptions: { codexProviderId: 'provider-a' },
    requestOptions: { runnerModelProvider: 'provider-a' },
    expected: false,
  },
  {
    label: 'runnerModelProvider supersedes stale codexProviderId for a replacement',
    taskOptions: { codexProviderId: 'provider-a' },
    requestOptions: { runnerModelProvider: 'provider-b', codexProviderId: 'provider-a' },
    expected: true,
  },
  {
    label:
      'runnerModelProvider pointing to the unavailable provider still blocks despite codexProviderId',
    taskOptions: { codexProviderId: 'provider-a' },
    requestOptions: { runnerModelProvider: 'provider-a', codexProviderId: 'provider-b' },
    expected: false,
  },
  {
    label: 'runnerModelProvider precedence also applies to the saved task selection',
    taskOptions: { runnerModelProvider: 'provider-a', codexProviderId: 'provider-b' },
    requestOptions: { codexProviderId: 'provider-b' },
    expected: true,
  },
  {
    label: 'runnerModelProvider conflict against selectedModel without saved taskSelection',
    taskOptions: null,
    requestOptions: { runnerModelProvider: 'provider-a', codexProviderId: 'provider-b' },
    expected: false,
  },
])(
  'follows execution provider precedence when comparing an explicit model to an unavailable saved task model ($label)',
  async ({ taskOptions, requestOptions, expected }) => {
    const savedUnavailable = {
      name: 'gpt-5.4',
      type: 'runtime' as const,
      provider: 'local' as const,
      config: { codexProviderId: 'provider-a' },
      runtime: { family: 'codex' as const, provider: 'provider-a' },
    }
    const { address, store, send, prepare, messaging } = messagingFixture(
      {
        models: [],
        isSelectionReady: false,
        isConfiguredModelUnavailable: true,
      },
      {
        selectionResolved: true,
        selectionReady: false,
        taskSelection: taskOptions
          ? {
              modelName: 'gpt-5.4',
              modelType: 'runtime',
              options: taskOptions,
            }
          : null,
        selectedModel: savedUnavailable,
        activeModel: savedUnavailable,
      }
    )
    prepare.mockResolvedValue(true)
    const onError = vi.fn()
    try {
      await expect(
        messaging.sendRuntimePaneMessage(
          {
            address,
            message: 'Continue',
            modelId: 'gpt-5.4',
            modelType: 'runtime',
            modelOptions: requestOptions,
          },
          { onError }
        )
      ).resolves.toBe(expected)
      if (expected) {
        expect(send).toHaveBeenCalledOnce()
        expect(onError).not.toHaveBeenCalled()
      } else {
        expect(send).not.toHaveBeenCalled()
        expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
      }
    } finally {
      store.remove(address)
    }
  }
)

test('resolves catalog compatibility using runnerModelProvider precedence and indexed lookup without scanning on send', async () => {
  const disabledProvider = {
    name: 'gpt-5.4',
    type: 'runtime' as const,
    provider: 'local' as const,
    config: { codexProviderId: 'provider-a' },
    runtime: { family: 'codex' as const, provider: 'provider-a' },
    compatibilityDisabled: true,
  }
  const enabledProvider = {
    name: 'gpt-5.4',
    type: 'runtime' as const,
    provider: 'local' as const,
    config: { codexProviderId: 'provider-b' },
    runtime: { family: 'codex' as const, provider: 'provider-b' },
  }
  let catalogReads = 0
  const backingModels = [disabledProvider, enabledProvider]
  const trackedModels = new Proxy(backingModels, {
    get(target, prop, receiver) {
      if (prop === '0' || prop === '1' || prop === Symbol.iterator) {
        catalogReads += 1
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const { address, store, send, prepare, messaging } = messagingFixture(
    {
      models: trackedModels,
      isSelectionReady: false,
      isConfiguredModelUnavailable: true,
    },
    {
      selectionResolved: true,
      selectionReady: false,
      taskSelection: {
        modelName: 'gpt-5.4',
        modelType: 'runtime',
        options: { codexProviderId: 'provider-a' },
      },
      selectedModel: disabledProvider,
      activeModel: disabledProvider,
    }
  )
  prepare.mockResolvedValue(true)
  const onError = vi.fn()
  const readsAfterMount = catalogReads
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        {
          address,
          message: 'Blocked disabled provider',
          modelId: 'gpt-5.4',
          modelType: 'runtime',
          modelOptions: { runnerModelProvider: 'provider-a', codexProviderId: 'provider-b' },
        },
        { onError }
      )
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))

    onError.mockClear()
    await expect(
      messaging.sendRuntimePaneMessage(
        {
          address,
          message: 'Allowed enabled provider',
          modelId: 'gpt-5.4',
          modelType: 'runtime',
          modelOptions: { runnerModelProvider: 'provider-b', codexProviderId: 'provider-a' },
        },
        { onError }
      )
    ).resolves.toBe(true)

    await expect(
      messaging.sendRuntimePaneMessage(
        {
          address,
          message: 'Allowed independent catalog miss',
          modelId: 'Huoshan-DS-V4.1-Flash',
          modelType: 'public',
          modelOptions: {
            weworkCloudModelNamespace: 'default',
            weworkCloudModelResourceUserId: '0',
          },
        },
        { onError }
      )
    ).resolves.toBe(true)

    expect(send).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
    expect(catalogReads).toBe(readsAfterMount)
  } finally {
    store.remove(address)
  }
})

test('blocks a current-task send whose explicit request model is compatibility-disabled even when the pane selection is ready', async () => {
  const readyModel = {
    name: 'Huoshan-DS-V4.1-Flash',
    type: 'public' as const,
    provider: 'cloud' as const,
  }
  const disabledModel = {
    name: 'disabled-model',
    type: 'runtime' as const,
    provider: 'local' as const,
    compatibilityDisabled: true,
  }
  const { address, store, send, messaging } = messagingFixture(
    {
      models: [readyModel, disabledModel],
      isSelectionReady: true,
      isConfiguredModelUnavailable: false,
    },
    {
      selectionResolved: true,
      selectionReady: true,
      selectedModel: readyModel,
      activeModel: readyModel,
    }
  )
  const onError = vi.fn()
  try {
    await expect(
      messaging.sendRuntimePaneMessage(
        { address, message: 'Continue', modelId: 'disabled-model', modelType: 'runtime' },
        { onError }
      )
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(i18n.t('workbench.harness_model_required'))
  } finally {
    store.remove(address)
  }
})

describe('runtimeSendError', () => {
  test('uses the localized send message for an unrecognized executor rejection', () => {
    const fallback = i18n.t('workbench.project_chat_send_failed')
    expect(runtimeSendError(new Error('unexpected response body from executor'), fallback)).toBe(
      fallback
    )
  })

  test.each([
    ['RUNNER_MODEL_UNAVAILABLE', 'operation_errors.model'],
    ['background_terminals_clean_failed', 'operation_errors.stop_cleanup_pending'],
  ] as const)('preserves recovery guidance for %s', (code, guidance) => {
    const error = Object.assign(new Error('executor rejected the message'), { code })
    expect(runtimeSendError(error, i18n.t('workbench.project_chat_send_failed'))).toBe(
      i18n.t(guidance)
    )
  })

  test('localizes an unsupported remote Team backend', () => {
    expect(runtimeSendError(new Error('REMOTE_TEAM_BACKEND_UNSUPPORTED'), 'fallback')).toBe(
      i18n.t('workbench.remote_team_backend_unsupported')
    )
  })

  test('maps storage and worktree failure codes to actionable recovery guidance', () => {
    const fallback = i18n.t('workbench.project_chat_send_failed')
    expect(
      runtimeSendError(
        Object.assign(new Error('save failed'), { errorCode: 'runtime_task_save_failed' }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.storage'))
    expect(
      runtimeSendError(
        Object.assign(new Error('missing ref'), { code: 'worktree_ref_not_found' }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.worktree_ref'))
    expect(
      runtimeSendError(
        Object.assign(new Error('not a git repo'), { code: 'worktree_source_not_git' }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.worktree_source'))
    expect(
      runtimeSendError(
        Object.assign(new Error('prepare failed'), { code: 'worktree_prepare_failed' }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.worktree_prepare'))
    expect(
      runtimeSendError(
        Object.assign(new Error('response too large'), {
          code: 'runtime_rpc_response_too_large',
        }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.response_too_large'))
    expect(
      runtimeSendError(
        Object.assign(new Error('response too large'), { code: 'app_ipc_response_too_large' }),
        fallback
      )
    ).toBe(i18n.t('operation_errors.response_too_large'))
  })
})

describe('buildOptimisticRuntimeWorkspace', () => {
  test('does not pollute a local device workspace with a synthetic frontend projectId', () => {
    const baseWorkspace = {
      deviceId: 'local',
      workspacePath: '/repos/demo',
      workspaceKind: 'workspace' as const,
      mapped: true,
      available: true,
      tasks: [],
    }
    const workspace = buildOptimisticRuntimeWorkspace({
      baseWorkspace,
      devices: [],
      deviceId: 'local',
      workspacePath: '/repos/demo',
      projectId: 900001,
      hasProject: true,
    })

    expect(workspace.projectId).toBeUndefined()
    expect(workspace.workspaceKind).toBe('workspace')
    expect(workspace.mapped).toBe(true)
  })

  test('preserves backend projectId on backend project workspaces', () => {
    const baseWorkspace = {
      id: 7,
      projectId: 42,
      deviceId: 'local',
      workspacePath: '/repos/demo',
      workspaceKind: 'workspace' as const,
      mapped: true,
      available: true,
      tasks: [],
    }
    const workspace = buildOptimisticRuntimeWorkspace({
      baseWorkspace,
      devices: [],
      deviceId: 'local',
      workspacePath: '/repos/demo',
      projectId: 42,
      hasProject: true,
    })

    expect(workspace.projectId).toBe(42)
  })
})

describe('buildRuntimeTaskCreateHandle', () => {
  test('retains the Team identity before the runtime task is bound', () => {
    expect(buildRuntimeTaskCreateHandle(null, { wegentTeamId: 1880 })).toEqual({
      wegentTeam: { id: 1880 },
    })
  })
  test('keeps board ownership in the optimistic runtime address', () => {
    expect(
      buildRuntimeTaskCreateHandle(null, {
        cloudProjectId: 'project-1',
        origin: {
          type: 'board_task',
          cloudProjectId: 'project-1',
          loopItemId: 'ISSUE-1',
          projectStore: 'backend',
        },
      })
    ).toEqual({
      cloudProjectId: 'project-1',
      origin: {
        type: 'board_task',
        cloudProjectId: 'project-1',
        loopItemId: 'ISSUE-1',
        projectStore: 'backend',
      },
    })
  })
})

describe('resolveRuntimeTaskCreateWorkspacePath', () => {
  test('requires the Executor planned path for a managed workspace task', () => {
    expect(() =>
      resolveRuntimeTaskCreateWorkspacePath({
        sourcePath: '/workspace/project',
        requestedManagedWorkspace: true,
      })
    ).toThrow('did not return a planned workspace path')
  })

  test('rejects a managed workspace response that falls back to the base workspace', () => {
    expect(() =>
      resolveRuntimeTaskCreateWorkspacePath({
        sourcePath: '/workspace/project/',
        responsePath: '/workspace/project',
        requestedManagedWorkspace: true,
      })
    ).toThrow('returned the base workspace path')
  })
})

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: -1,
    filename: 'screenshot.png',
    file_size: 4,
    mime_type: 'image/png',
    status: 'ready',
    file_extension: '.png',
    created_at: '2026-08-11T00:00:00.000Z',
    local_path: '/Users/me/.wework/workspace/attachments/draft/screenshot.png',
    ...overrides,
  }
}

function device(deviceId: string, deviceType: DeviceInfo['device_type']): DeviceInfo {
  return {
    id: 1,
    device_id: deviceId,
    name: deviceId,
    status: 'online',
    is_default: false,
    device_type: deviceType,
  }
}

describe('runtimeThreadId', () => {
  test('falls back to the runtime handle thread id', () => {
    expect(
      runtimeThreadId({
        deviceId: 'local-device',
        taskId: 'task-1',
        runtimeHandle: { threadId: 'thread-from-handle' },
      })
    ).toBe('thread-from-handle')
  })
})

function peerAppDevice(): DeviceInfo {
  return {
    ...device('app', 'app'),
    execution_target_id: 'peer-target',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
  }
}

describe('resolveTemporaryChatSource', () => {
  test('rejects an unsupported peer App side source before uploading an image', async () => {
    const upload = vi.fn().mockResolvedValue(attachment({ id: 42, local_path: undefined }))
    const { messaging, prepare, createRuntimeTask } = messagingFixture(
      {},
      {},
      { devices: [peerAppDevice()] },
      upload
    )
    prepare.mockResolvedValue(true)
    const onError = vi.fn()
    const result = await messaging.createTemporaryRuntimeTask('', {
      source: {
        deviceId: 'peer-target',
        runtime: 'acp',
        taskId: 'source',
        workspacePath: '/project',
        runtimeHandle: {
          providerInstanceId: 'test',
          executorSession: { sessionId: 'source', canFork: true },
        },
      },
      attachments: [attachment()],
      onError,
    })
    expect(upload).not.toHaveBeenCalled()
    expect(createRuntimeTask).not.toHaveBeenCalled()
    expect(result).toBe(false)
    expect(onError).toHaveBeenCalledWith(i18n.t('operation_errors.remote_app_side_source'))
  })

  test.each(['local', 'uploaded'])('starts a side chat with only a %s image', async source => {
    const { messaging, prepare, createRuntimeTask } = messagingFixture()
    prepare.mockResolvedValue(true)
    const image = source === 'local' ? attachment() : attachment({ id: 42, local_path: undefined })
    const context = temporarySendContext({
      instanceId: 'image-only-side-chat',
      attachmentSelection: temporaryAttachments([image]),
      sendRuntimePaneMessage: messaging.sendRuntimePaneMessage,
    })
    context.address = null
    context.source = {
      deviceId: 'device',
      taskId: 'source',
      threadId: 'thread',
      workspacePath: '/work/project',
    }
    context.createTask = undefined
    context.createTemporaryRuntimeTask = messaging.createTemporaryRuntimeTask
    context.conversationQueue = new RuntimeConversationQueue<number>()

    context.goalDraftActive = true
    await expect(sendTemporaryChatMessage(context, '  ')).resolves.toBe(false)
    expect(context.attachmentSelection.resetAttachments).not.toHaveBeenCalled()

    context.goalDraftActive = false
    await expect(sendTemporaryChatMessage(context, '  ')).resolves.toBe(true)
    expect(createRuntimeTask.mock.calls[0][0]).toMatchObject({
      ephemeral: true,
      message: image.local_path
        ? expect.stringContaining(image.filename)
        : i18n.t('workbench.message_sequence_attached_files'),
      attachments: image.local_path ? [image] : [],
      attachmentIds: image.local_path ? [] : [image.id],
      sideSource: context.source,
    })
  })

  test.each([false, true])(
    'keeps the selected workspace without sending a native fork when canFork=%s and the draft is independent',
    async canFork => {
      const { messaging, prepare, createRuntimeTask, listRuntimeWork } = messagingFixture(
        {},
        {},
        { devices: [device('local-device', 'local'), device('remote-device', 'remote')] }
      )
      prepare.mockResolvedValue(true)
      const source = {
        deviceId: 'remote-device',
        taskId: 'main-task',
        workspacePath: '/work/project',
        runtime: 'acp',
        runtimeHandle: {
          providerInstanceId: 'custom',
          executorSession: { sessionId: 'private', canFork },
        },
      }
      await messaging.createTemporaryRuntimeTask('Independent question', {
        source,
        nativeFork: !canFork,
      })
      const [request] = createRuntimeTask.mock.calls[0]
      expect(request).toMatchObject({
        deviceId: source.deviceId,
        workspacePath: source.workspacePath,
        ephemeral: true,
      })
      expect(request.sideSource).toBeUndefined()
      expect(request.execution).toBeUndefined()
      expect(listRuntimeWork).not.toHaveBeenCalled()
    }
  )

  test('starts and continues an App Key side chat without reloading the task list', async () => {
    const { messaging, prepare, createRuntimeTask, listRuntimeWork, send, refresh } =
      messagingFixture(
        {},
        {},
        { devices: [device('local-device', 'local'), device('remote-device', 'remote')] }
      )
    prepare.mockResolvedValue(true)
    const source = {
      deviceId: 'remote-device',
      taskId: 'main-task',
      workspacePath: '/work/project',
      runtime: 'acp',
      runtimeHandle: {
        providerInstanceId: 'antigravity_app',
        executorSession: { sessionId: 'private-session', canFork: true },
      },
    }
    const executionModel = {
      modelId: 'acp:["antigravity_app","gemini-4-neon-medium"]',
      modelType: 'runtime' as const,
      modelOptions: {
        providerInstanceId: 'antigravity_app',
        nativeModelId: 'gemini-4-neon-medium',
      },
    }
    const side = await messaging.createTemporaryRuntimeTask('Side question', {
      source,
      executionModel,
    })
    expect(side).toMatchObject({ deviceId: source.deviceId, runtime: 'acp' })
    expect(listRuntimeWork).not.toHaveBeenCalled()
    const [request] = createRuntimeTask.mock.calls[0]
    expect(request).toMatchObject({
      ...executionModel,
      runtime: 'acp',
      providerInstanceId: 'antigravity_app',
      deviceId: source.deviceId,
      workspacePath: source.workspacePath,
      ephemeral: true,
    })
    expect(request.taskId).not.toBe(source.taskId)
    expect(request.sideSource).toEqual({
      deviceId: source.deviceId,
      taskId: source.taskId,
      workspacePath: source.workspacePath,
      runtime: 'acp',
    })
    expect(request.workspaceSourceTask).toBeUndefined()
    expect(request.execution).toBeUndefined()
    if (!side) throw new Error('Missing temporary task address')
    expect(
      await messaging.sendRuntimePaneMessage({
        address: side,
        message: 'Continue',
        ephemeral: true,
      })
    ).toBe(true)
    expect(send.mock.calls[0][0]).toMatchObject({
      address: side,
      ...executionModel,
      ephemeral: true,
    })
    expect(listRuntimeWork).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  test('uses the settled task capability before the next inventory refresh without exposing the native ID', async () => {
    const { messaging, prepare, createRuntimeTask, store } = messagingFixture()
    prepare.mockResolvedValue(true)
    const source = {
      deviceId: 'local-device',
      taskId: 'source',
      workspacePath: '/project',
      runtime: 'acp',
    }
    store.syncRuntimeTask(source, {
      ...source,
      title: 'Parent',
      running: false,
      continuable: true,
      runtimeHandle: { providerInstanceId: 'custom', executorSession: { canFork: true } },
    })
    await messaging.createTemporaryRuntimeTask('Side question', { source, nativeFork: true })
    expect(createRuntimeTask.mock.calls[0][0].sideSource).toEqual(source)
  })

  test('rejects incomplete sources instead of creating an unrelated temporary task', async () => {
    const { messaging, prepare } = messagingFixture()
    const address = { deviceId: 'source-device', taskId: 'main-task', workspacePath: '/work' }
    for (const source of [
      null,
      { ...address, runtime: 'codex' },
      { ...address, runtime: 'acp', workspacePath: ' ' },
      { ...address, runtime: 'acp', taskId: '' },
    ]) {
      const onError = vi.fn()
      expect(await messaging.createTemporaryRuntimeTask('Side question', { source, onError })).toBe(
        false
      )
      expect(onError).toHaveBeenCalledWith('请先打开一个已有对话后再开始临时聊天')
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  test('hydrates a stale source address from the runtime work list', () => {
    expect(
      resolveTemporaryChatSource(
        {
          deviceId: 'local-device',
          taskId: 'task-1',
          runtimeHandle: { modelSelection: { modelName: 'gpt-5' } },
        },
        {
          projects: [],
          chats: [
            {
              deviceId: 'local-device',
              workspacePath: '/workspace',
              available: true,
              mapped: true,
              tasks: [
                {
                  taskId: 'task-1',
                  threadId: 'thread-1',
                  workspacePath: '/workspace',
                  title: 'Task',
                  runtime: 'codex',
                  runtimeHandle: { threadId: 'thread-1' },
                },
              ],
            },
          ],
          totalTasks: 1,
        }
      )
    ).toEqual({
      deviceId: 'local-device',
      taskId: 'task-1',
      runtime: 'codex',
      threadId: 'thread-1',
      workspacePath: '/workspace',
      runtimeHandle: {
        modelSelection: { modelName: 'gpt-5' },
        threadId: 'thread-1',
      },
    })
  })

  test('loads fresh runtime work when the cached source has no thread id', async () => {
    const listRuntimeWork = vi.fn().mockResolvedValue({
      projects: [],
      chats: [
        {
          deviceId: 'local-device',
          workspacePath: '/workspace',
          available: true,
          mapped: true,
          tasks: [
            {
              taskId: 'task-1',
              threadId: 'thread-1',
              workspacePath: '/workspace',
              title: 'Task',
              runtime: 'codex',
            },
          ],
        },
      ],
      totalTasks: 1,
    })

    await expect(
      loadTemporaryChatSource(
        {
          deviceId: 'local-device',
          taskId: 'task-1',
          runtimeHandle: { modelSelection: { modelName: 'gpt-5' } },
        },
        null,
        listRuntimeWork
      )
    ).resolves.toMatchObject({
      deviceId: 'local-device',
      taskId: 'task-1',
      threadId: 'thread-1',
      workspacePath: '/workspace',
    })
    expect(listRuntimeWork).toHaveBeenCalledTimes(1)
  })
})

describe('friendlyTitleForTask', () => {
  const taskExecutionModel = {
    modelId: 'local-model:current',
    modelType: 'runtime' as const,
    modelOptions: { collaborationMode: 'default' },
  }

  test('skips title generation when the previously selected title model is gone', () => {
    expect(
      friendlyTitleForTask(
        {
          friendlyTaskTitlesEnabled: true,
          friendlyTaskTitleModel: {
            modelName: 'local-model:removed',
            modelType: 'runtime',
            executionModelId: 'local-model:removed',
            executionModelType: 'runtime',
          },
        },
        [{ name: 'local-model:current', type: 'runtime' }] as never,
        taskExecutionModel
      )
    ).toBeNull()
  })
})

describe('prepareRuntimeAttachmentsForDevice', () => {
  test('admits a deferred image attachment before reading its source and retains the file for retry', async () => {
    const { failedPreparationFile, localRuntimeAttachments, prepareAttachmentFile } =
      await import('@/lib/runtime-attachments')
    const source = new File(['image'], 'selection-mask.png', { type: 'image/png' })
    const load = vi.fn().mockResolvedValue(source)
    const upload = vi.fn().mockRejectedValue(new Error('staging failed'))
    const pending = prepareAttachmentFile(source.name, source.type, load, upload)

    expect(pending.status).toBe('uploading')
    await Promise.resolve()
    expect(load).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    await expect(
      prepareRuntimeAttachmentsForDevice('local-device', [], [], localRuntimeAttachments([pending]))
    ).rejects.toThrow('staging failed')
    expect(failedPreparationFile(pending)).toBe(source)
  })

  test('retries a deferred attachment when reading its source fails', async () => {
    const { prepareAttachmentFile, resolvePreparingAttachments } =
      await import('@/lib/runtime-attachments')
    const source = new File(['image'], 'retry.png', { type: 'image/png' })
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce(source)
    const upload = vi
      .fn()
      .mockResolvedValue({ ...attachment, id: 42, filename: 'retry.png', status: 'ready' })
    const pending = prepareAttachmentFile(source.name, source.type, load, upload)

    await expect(resolvePreparingAttachments([pending])).rejects.toThrow('read failed')
    expect(pending.status).toBe('failed')
    const [prepared] = await resolvePreparingAttachments([pending])

    expect(prepared).toMatchObject({ id: 42, status: 'ready' })
    expect(load).toHaveBeenCalledTimes(2)
    expect(upload).toHaveBeenCalledOnce()
  })

  test('reports how to recover an unfinished attachment after its in-memory preparation is lost', async () => {
    await expect(
      prepareRuntimeAttachmentsForDevice(
        'local-device',
        [],
        [],
        [
          attachment({
            id: -42,
            status: 'uploading',
            filename: 'unfinished.png',
            local_path: undefined,
          }),
        ]
      )
    ).rejects.toThrow(
      i18n.t('workbench.attachment_preparation_unavailable', { filename: 'unfinished.png' })
    )
  })

  test('resolves a pending cloud upload into its remote ID before local-device transport', async () => {
    const { createPreparingAttachment, localRuntimeAttachments } =
      await import('@/lib/runtime-attachments')
    let finish!: (value: Attachment) => void
    const ready = new Promise<Attachment>(resolve => {
      finish = resolve
    })
    const pending = createPreparingAttachment(new File(['image'], 'pending.png'), ready)
    let delivered = false
    const preparing = prepareRuntimeAttachmentsForDevice(
      'local-device',
      [],
      [],
      localRuntimeAttachments([pending])
    ).then(result => {
      delivered = true
      return result
    })
    await Promise.resolve()
    expect(delivered).toBe(false)
    finish(attachment({ id: 42, local_path: undefined }))
    await expect(preparing).resolves.toEqual({ attachmentIds: [42], attachments: [] })
  })

  test.each(['cloud', 'remote'] as const)(
    'uploads a source file before sending to a %s device',
    async deviceType => {
      const localAttachment = attachment({
        local_path: 'C:\\Users\\alice\\Downloads\\screenshot.png',
      })
      const uploadedAttachment = attachment({ id: 42, local_path: undefined })
      const existingAttachment = attachment({
        id: 8,
        local_path: '/cloud/attachment.png',
        local_preview_url: '/cloud/attachment.png',
      })
      const upload = vi.fn().mockResolvedValue(uploadedAttachment)

      await expect(
        prepareRuntimeAttachmentsForDevice(
          'cloud-device',
          [device('cloud-device', deviceType)],
          [7],
          [localAttachment, existingAttachment],
          upload
        )
      ).resolves.toEqual({
        attachmentIds: [7, 8, 42],
        attachments: [
          attachment({
            id: 8,
            local_path: undefined,
            local_preview_url: undefined,
          }),
          uploadedAttachment,
        ],
      })
      expect(upload).toHaveBeenCalledWith(localAttachment)
    }
  )

  test('uploads to an enabled peer App but keeps local App attachments on the device', async () => {
    const app = device('app', 'app')
    const peer = peerAppDevice()
    const image = attachment()
    const uploaded = attachment({ id: 42, local_path: undefined })
    const upload = vi.fn().mockResolvedValue(uploaded)
    await expect(
      prepareRuntimeAttachmentsForDevice('app', [app], [], [image], upload)
    ).resolves.toEqual({ attachmentIds: [], attachments: [image] })
    expect(upload).not.toHaveBeenCalled()
    await expect(
      prepareRuntimeAttachmentsForDevice('peer-target', [peer], [], [image], upload)
    ).resolves.toEqual({ attachmentIds: [42], attachments: [uploaded] })
    expect(upload).toHaveBeenCalledTimes(1)
  })

  test('resolves attachments by remote alias and rejects an ambiguous target before upload', async () => {
    const remote = { ...device('primary', 'remote'), execution_target_id: 'target' }
    const upload = vi.fn().mockResolvedValue(attachment({ id: 42, local_path: undefined }))
    const local = attachment()
    const result = await prepareRuntimeAttachmentsForDevice('target', [remote], [], [local], upload)
    expect(result.attachmentIds).toEqual([42])
    await expect(
      prepareRuntimeAttachmentsForDevice(
        'target',
        [remote, { ...device('secondary', 'local'), execution_target_id: 'target' }],
        [],
        [local],
        upload
      )
    ).rejects.toThrow(i18n.t('standIn.errors.executor_ambiguous'))
    expect(upload).toHaveBeenCalledTimes(1)
  })

  test('blocks cloud sending when local attachment upload is unavailable', async () => {
    await expect(
      prepareRuntimeAttachmentsForDevice(
        'cloud-device',
        [device('cloud-device', 'cloud')],
        [],
        [attachment()]
      )
    ).rejects.toThrow('当前无法将本地附件上传到云设备')
  })
})

describe('runtimeExecutablePathForTarget', () => {
  test('keeps a configured executable while local device discovery is pending', () => {
    expect(
      runtimeExecutablePathForTarget({
        executablePath: '/tmp/claude',
        targetDevice: null,
      })
    ).toBe('/tmp/claude')
  })

  test('prefers an explicit remote executor over stale local workspace metadata', () => {
    expect(
      runtimeExecutablePathForTarget({
        executablePath: '/tmp/claude',
        targetDevice: {
          device_id: 'remote-device',
          device_type: 'cloud',
          status: 'online',
        },
        workspaceSource: 'local',
      })
    ).toBeUndefined()
  })
})
