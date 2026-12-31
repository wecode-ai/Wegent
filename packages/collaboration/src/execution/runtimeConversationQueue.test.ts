import { reorderLocalQueuedMessages } from '@wegent/chat-core/conversation-queue'
import { describe, expect, it, vi } from 'vitest'
import {
  RuntimeConversationQueue,
  runtimeQueuedMessageRequest,
  type RuntimeConversationQueuePort,
} from './runtimeConversationQueue'
import type { RuntimePaneQueuedMessage } from '@wegent/chat-core/conversation-queue'

const message = (id: string): RuntimePaneQueuedMessage => ({
  id,
  content: `Message ${id}`,
  status: 'queued',
  createdAt: '2026-09-17T00:00:00Z',
})
function setup() {
  let revision = 0
  const queue = new RuntimeConversationQueue<number>()
  const port: RuntimeConversationQueuePort<number> = {
    send: vi.fn().mockResolvedValue({ sent: true }),
    guide: vi.fn().mockResolvedValue({ sent: true }),
    lifecycle: () => revision,
    lifecycleChanged: previous => previous !== revision,
    isBusyError: error => error === 'busy',
    sendFailedText: 'Send failed',
    guidanceFailedText: 'Guide failed',
  }
  return { queue, port, transition: () => revision++ }
}
const applied = (id: string) => ({
  guidanceId: `server-${id}`,
  clientGuidanceId: id,
  message: `Message ${id}`,
  appliedAtMs: 1,
})

describe('shared PC and Web conversation queue', () => {
  it.each(['one', 'two'])(
    'preserves admission order when %s finishes preparing first',
    async first => {
      const { queue, port, transition } = setup()
      const finish = {
        one: queue.beginPreparation(message('one'), 'Preparing'),
        two: queue.beginPreparation(message('two'), 'Preparing'),
      }
      const order = first === 'one' ? (['one', 'two'] as const) : (['two', 'one'] as const)
      for (const id of order) {
        finish[id]({ ...message(id), content: 'Prepared ' + id })
        await queue.send(id, port)
        expect(vi.mocked(port.send).mock.calls.map(([m]) => m.content)).toEqual(
          id === 'two' && first === 'two' ? [] : ['Prepared one']
        )
      }
      transition()
      await queue.pump(port, false)
      expect(vi.mocked(port.send).mock.calls.map(([m]) => m.content)).toEqual([
        'Prepared one',
        'Prepared two',
      ])
    }
  )

  it('lets an explicit interrupt pass a preparation without delivering incomplete content', async () => {
    const { queue, port, transition } = setup()
    const finish = queue.beginPreparation(message('one'), 'Preparing')
    queue.enqueue(message('two'))
    await expect(queue.send('one', port, 'interrupt')).resolves.toBe(false)
    await expect(queue.send('two', port, 'interrupt')).resolves.toBe(true)
    finish(message('one'))
    transition()
    await queue.pump(port, false)
    expect(vi.mocked(port.send).mock.calls.map(([m]) => m.id)).toEqual(['two', 'one'])
  })

  it('allows editing or removing an incomplete reply but never delivers it', async () => {
    const { queue, port } = setup()
    const item = message('one')
    queue.beginPreparation(item, 'Preparing')({ ...item, status: 'failed', error: 'Unavailable' })
    expect(queue.canDeliver(item.id)).toBe(false)
    await expect(queue.guide(item.id, port, true)).resolves.toBe(false)
    await expect(queue.send(item.id, port)).resolves.toBe(false)
    expect(queue.take(item.id)?.content).toBe(item.content)
  })

  it('keeps failed drafts editable without sending them when a side chat opens', async () => {
    const draft = new RuntimeConversationQueue<number>()
    const { queue, port } = setup()
    const failed = { ...message('first'), status: 'failed' as const, error: 'Offline' }
    draft.enqueue(failed)
    draft.beginPreparation(message('quote'), 'Preparing')({
      ...message('quote'),
      status: 'failed',
      error: 'Unavailable',
    })
    draft.enqueue(message('next'))
    draft.moveDraftsTo(queue)
    expect(draft.getSnapshot()).toEqual([])
    await queue.pump(port, false)
    expect(port.send).toHaveBeenCalledExactlyOnceWith(message('next'))
    expect(queue.take('first')).toEqual(failed)
    expect(queue.canDeliver('quote')).toBe(false)
    expect(queue.take('quote')?.content).toBe('Message quote')
  })

  it.each(['before', 'after'])(
    'drains successive replies when each turn returns to the same idle state (%s send acknowledgement)',
    async acknowledgement => {
      let phase = 'idle'
      const queue = new RuntimeConversationQueue<string>()
      const port: RuntimeConversationQueuePort<string> = {
        ...setup().port,
        lifecycle: () => phase,
        lifecycleChanged: previous => previous !== phase,
      }
      for (const id of ['one', 'two', 'three']) queue.enqueue(message(id))

      for (const [index, id] of ['one', 'two', 'three'].entries()) {
        let accept!: (result: { sent: boolean }) => void
        vi.mocked(port.send).mockReturnValueOnce(new Promise(resolve => (accept = resolve)))
        const sending = queue.pump(port, false)
        expect(port.send).toHaveBeenCalledTimes(index + 1)
        expect(port.send).toHaveBeenLastCalledWith(message(id))
        await queue.pump(port, false)
        expect(port.send).toHaveBeenCalledTimes(index + 1)

        if (acknowledgement === 'before') {
          accept({ sent: true })
          await sending
          await queue.pump(port, false)
          expect(port.send).toHaveBeenCalledTimes(index + 1)
        }
        phase = 'running'
        await queue.pump(port, true)
        expect(port.send).toHaveBeenCalledTimes(index + 1)
        phase = 'idle'
        if (acknowledgement === 'after') {
          await queue.pump(port, false)
          expect(port.send).toHaveBeenCalledTimes(index + 1)
          accept({ sent: true })
          await sending
        }
      }
      expect(queue.getSnapshot()).toEqual([])
    }
  )

  it('rejects direct sends while waiting for the accepted turn to enter the lifecycle', async () => {
    const { queue, port, transition } = setup()
    let accept!: (result: { sent: boolean }) => void
    vi.mocked(port.send).mockReturnValueOnce(new Promise(resolve => (accept = resolve)))
    queue.enqueue(message('one'))
    queue.enqueue(message('two'))

    const sending = queue.send('one', port)
    expect(port.send).toHaveBeenCalledWith(message('one'))
    await expect(queue.send('two', port)).resolves.toBe(false)
    expect(port.send).toHaveBeenCalledTimes(1)

    accept({ sent: true })
    await sending
    await expect(queue.send('two', port)).resolves.toBe(false)
    transition()
    await queue.pump(port, false)
    expect(port.send).toHaveBeenLastCalledWith(message('two'))
  })

  it('waits while busy and dispatches FIFO once per confirmed lifecycle transition', async () => {
    const { queue, port, transition } = setup()
    queue.enqueue(message('one'))
    queue.enqueue(message('two'))
    await queue.pump(port, true)
    expect(port.send).not.toHaveBeenCalled()
    await queue.pump(port, false)
    expect(port.send).toHaveBeenCalledWith(message('one'))
    await queue.pump(port, false)
    expect(port.send).toHaveBeenCalledTimes(1)
    transition()
    await queue.pump(port, false)
    expect(port.send).toHaveBeenLastCalledWith(message('two'))
    expect(queue.getSnapshot()).toEqual([])
  })
  it.each(['response', 'exception'])(
    'keeps a busy %s queued without retry loops until a state change',
    async kind => {
      const { queue, port, transition } = setup()
      if (kind === 'response')
        vi.mocked(port.send).mockResolvedValueOnce({
          sent: false,
          error: 'busy',
        })
      else vi.mocked(port.send).mockRejectedValueOnce(new Error('busy'))
      queue.enqueue(message('one'))
      await queue.pump(port, false)
      expect(queue.getSnapshot()[0]).toMatchObject({
        status: 'queued',
        error: undefined,
      })
      await queue.pump(port, false)
      expect(port.send).toHaveBeenCalledTimes(1)
      transition()
      await queue.pump(port, false)
      expect(queue.getSnapshot()).toEqual([])
    }
  )
  it('retries a busy send when the lifecycle settled before the rejection arrived', async () => {
    const { queue, port, transition } = setup()
    let rejectBusy!: (result: { sent: boolean; error: string }) => void
    vi.mocked(port.send).mockReturnValueOnce(new Promise(resolve => (rejectBusy = resolve)))
    queue.enqueue(message('one'))

    const sending = queue.pump(port, false)
    transition()
    rejectBusy({ sent: false, error: 'busy' })
    await sending

    expect(queue.getSnapshot()[0]).toMatchObject({
      status: 'queued',
      error: undefined,
    })
    await queue.pump(port, false)
    expect(port.send).toHaveBeenCalledTimes(2)
    expect(queue.getSnapshot()).toEqual([])
  })
  it('prevents duplicate dispatch and editing or removing an in-flight message', async () => {
    const { queue, port } = setup()
    let finish!: (result: { sent: boolean }) => void
    vi.mocked(port.send).mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    queue.enqueue(message('one'))
    const sending = queue.pump(port, false)
    await queue.pump(port, false)
    queue.cancel('one')
    expect(queue.revise('one', 'too late')).toBe(false)
    expect(queue.take('one')).toBeNull()
    expect(port.send).toHaveBeenCalledTimes(1)
    finish({ sent: true })
    await sending
    expect(queue.getSnapshot()).toEqual([])
  })
  it('revises a pending message in place without losing its identity or model', () => {
    const { queue } = setup()
    const first = { ...message('one'), modelId: 'original-model' }
    queue.enqueue(first)
    queue.enqueue(message('two'))
    expect(queue.revise('one', '   ')).toBe(false)
    expect(queue.revise('one', 'Revised')).toBe(true)
    expect(queue.getSnapshot()).toEqual([{ ...first, content: 'Revised' }, message('two')])
  })
  it('retains non-busy failures for editing and restores the original attachment and model payload', async () => {
    const { queue, port } = setup()
    vi.mocked(port.send).mockRejectedValueOnce(new Error('Device offline'))
    const pending = {
      ...message('one'),
      modelId: 'chosen-model',
      modelOptions: { reasoningEffort: 'high' },
      attachments: [{ id: 3, filename: 'a.png' }],
    }
    queue.enqueue(pending)
    await queue.pump(port, false)
    expect(queue.getSnapshot()[0]).toMatchObject({
      status: 'failed',
      error: 'Device offline',
    })
    await queue.pump(port, false)
    expect(port.send).toHaveBeenCalledTimes(1)
    expect(queue.take('one')).toMatchObject({ ...pending, status: 'failed' })
    expect(queue.getSnapshot()).toEqual([])
  })
  it('keeps accepted guidance visible until applied and handles an applied event before the response', async () => {
    const { queue, port } = setup()
    queue.enqueue(message('one'))
    await queue.guide('one', port, true)
    expect(queue.getSnapshot()[0]).toMatchObject({
      status: 'sending',
      deliveryMode: 'guidance',
    })
    expect(queue.applyGuidance(applied('unrelated'))).toBeNull()
    expect(queue.applyGuidance(applied('one'))?.id).toBe('one')
    queue.enqueue(message('two'))
    vi.mocked(port.guide).mockImplementationOnce(async () => {
      queue.applyGuidance(applied('two'))
      return { sent: true }
    })
    await queue.guide('two', port, true)
    expect(queue.getSnapshot()).toEqual([])
  })
  it('exposes rejected guidance and reconciles applied guidance recovered from canonical history', async () => {
    const { queue, port } = setup()
    queue.enqueue(message('one'))
    vi.mocked(port.guide).mockResolvedValueOnce({
      sent: false,
      error: 'Question closed',
    })
    await queue.guide('one', port, true)
    expect(queue.getSnapshot()[0]).toMatchObject({
      status: 'failed',
      error: 'Question closed',
      deliveryMode: undefined,
    })
    await queue.guide('one', port, true)
    queue.reconcileGuidance(new Set(['one']))
    expect(queue.getSnapshot()).toEqual([])
  })
  it.each([
    undefined,
    { startNewSession: true, expectedThreadId: 'submitted-thread' },
    { startNewSession: false, expectedThreadId: 'submitted-thread' },
  ])('preserves the submitted session boundary: %j', boundary => {
    const request = runtimeQueuedMessageRequest(
      {
        address: { deviceId: 'device', taskId: 'task' },
        ...(boundary
          ? {
              startNewSession: !boundary.startNewSession,
              expectedThreadId: 'stale-context',
            }
          : {}),
      },
      { ...message('session-boundary'), ...boundary }
    )

    if (boundary) {
      expect(request).toMatchObject(boundary)
    } else {
      expect(request).not.toHaveProperty('startNewSession')
      expect(request).not.toHaveProperty('expectedThreadId')
    }
  })

  it.each(['Cloud responsibilities', '', undefined])(
    'uses the queued assistant instructions instead of later pane state (%j)',
    assistantPrompt => {
      const request = runtimeQueuedMessageRequest(
        { address: { deviceId: 'device', taskId: 'task' }, assistantPrompt: 'Later instructions' },
        { ...message('assistant'), assistantPrompt }
      )
      expect(request.assistantPrompt).toBe(assistantPrompt)
    }
  )

  it.each([undefined, 'private_discussion'] as const)(
    'preserves queued conversation scope %s even when the active pane has the opposite scope',
    conversationContext => {
      const request = runtimeQueuedMessageRequest(
        {
          address: { deviceId: 'device', taskId: 'task' },
          conversationContext: conversationContext ? undefined : 'private_discussion',
        },
        {
          ...message('source-context'),
          conversationContext,
          origin: { source: 'manual', external_id: 'source-intent' },
          cloudProjectId: 'source-project',
          additionalContext: {
            source: { value: 'source-intent', kind: 'application' },
          },
        }
      )
      expect(request.conversationContext).toBe(conversationContext)
      expect(request).toMatchObject({
        clientUserMessageId: 'source-context',
        cloudProjectId: 'source-project',
        origin: { source: 'manual', external_id: 'source-intent' },
        additionalContext: {
          source: { value: 'source-intent', kind: 'application' },
        },
      })
    }
  )

  it('addresses remote and local attachments correctly and freezes the submitted model selection', () => {
    const request = runtimeQueuedMessageRequest(
      {
        address: { deviceId: 'device', taskId: 'task' },
        modelId: 'changed-after-enqueue',
        modelSelection: { modelName: 'changed-after-enqueue', options: {} },
      },
      {
        ...message('one'),
        modelId: 'original',
        modelType: 'user',
        modelOptions: {
          weworkCloudModelNamespace: 'team',
          weworkCloudModelResourceUserId: '42',
        },
        attachments: [
          { id: 3, filename: 'cloud.txt' },
          {
            id: -1,
            filename: 'local.txt',
            local_path: '/repo/local.txt',
            text_content: 'ui-only',
          },
        ],
      }
    )
    expect(request).toMatchObject({
      clientUserMessageId: 'one',
      modelSelection: {
        modelName: 'original',
        modelType: 'user',
        options: {
          weworkCloudModelNamespace: 'team',
          weworkCloudModelResourceUserId: '42',
        },
      },
      attachmentIds: [3],
      attachments: [{ id: -1, local_path: '/repo/local.txt' }],
    })
    expect(request.attachments?.[0].text_content).toBeUndefined()
  })
})

it('reorders adjacent local drafts in both directions without moving server or in-flight slots', () => {
  const sending = { ...message('sending'), status: 'sending' as const }
  const server = { ...message('server'), runtimeQueued: true }
  const failed = { ...message('failed'), status: 'failed' as const }
  const first = message('one')
  const second = message('two')
  const hidden = { ...message('hidden'), awaitingGuidanceAcceptance: true }
  const input = [sending, first, server, hidden, second, failed]
  const reordered = reorderLocalQueuedMessages(input, 'one', 'two')
  expect(reordered).toEqual([sending, second, server, hidden, first, failed])
  expect(input).toEqual([sending, first, server, hidden, second, failed])
  expect(reordered[0]).toBe(sending)
  expect(reordered[2]).toBe(server)
  expect(reordered[3]).toBe(hidden)
  expect(reordered[5]).toBe(failed)
  expect(reorderLocalQueuedMessages(reordered, 'one', 'two')).toEqual(input)
})

it('rejects missing, unchanged, nonqueued and runtime-owned reorder targets', () => {
  const input = [
    message('one'),
    { ...message('server'), runtimeQueued: true },
    { ...message('failed'), status: 'failed' as const },
  ]
  for (const [source, target] of [
    ['missing', 'one'],
    ['one', 'missing'],
    ['one', 'one'],
    ['server', 'one'],
    ['one', 'server'],
    ['failed', 'one'],
    ['one', 'failed'],
  ]) {
    expect(reorderLocalQueuedMessages(input, source, target)).toBe(input)
  }
})
