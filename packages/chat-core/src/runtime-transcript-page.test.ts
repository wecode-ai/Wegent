import { describe, expect, it } from 'vitest'
import type { NormalizedRuntimeMessage, RuntimeTranscriptResponse } from './runtime'
import { projectRuntimePaneTranscript, transcriptRangeFromPage } from './runtime-transcript-page'

const tail: RuntimeTranscriptResponse = {
  runtime: 'codex',
  workspacePath: '/workspace',
  messages: [],
  turns: [
    {
      id: 'long-turn',
      status: 'completed',
      items: [
        { id: 'answer', type: 'assistant_text', content: 'Complete answer' },
      ],
    },
  ],
  hasMoreBefore: true,
  beforeCursor: 'older-items',
}

describe('body-independent recovery receipts', () => {
  it('preserves explicit receipts while the user body and older accepted turns are absent', () => {
    const page = projectRuntimePaneTranscript({
      ...tail,
      acceptedClientUserMessageIds: ['long-turn-request', 'older-turn-request'],
    })
    expect(page.acceptedClientUserMessageIds).toEqual([
      'long-turn-request',
      'older-turn-request',
    ])
    expect(page.turns[0].items.map((item) => item.type)).toEqual([
      'assistant_text',
    ])
    expect(page.messages).toEqual([])
    expect(page.hasMoreBefore).toBe(true)
  })

  it('distinguishes an explicit empty receipt from a runtime that supplied no receipt', () => {
    expect(projectRuntimePaneTranscript(tail)).not.toHaveProperty(
      'acceptedClientUserMessageIds',
    )
    expect(
      projectRuntimePaneTranscript({
        ...tail,
        acceptedClientUserMessageIds: [],
      }),
    ).toHaveProperty('acceptedClientUserMessageIds', [])
  })
})

it.each(['messages', 'runtimeTurns'] as const)(
  'normalizes legacy attachment metadata in transcript %s',
  source => {
    const documentPath = 'C:\\work\\abc.pdf'
    const attachment = {
      file_size: 128,
      status: 'ready',
      created_at: '2026-11-05T09:00:00Z',
    } as const
    const message: NormalizedRuntimeMessage = {
      id: 'user-1',
      role: 'user',
      content: 'See attachments',
      status: 'done',
      attachments: [
        { ...attachment, id: -1, filename: 'abc.pdf', local_path: documentPath },
        { ...attachment, id: -2, filename: 'screen.PNG', mime_type: null, file_extension: null },
        { ...attachment, id: -3, filename: 'image', mime_type: 'image/jpeg', file_extension: '.jpeg' },
      ],
    }
    const page = projectRuntimePaneTranscript({
      runtime: 'codex',
      workspacePath: 'C:\\work',
      messages: source === 'messages' ? [message] : [],
      runtimeTurns:
        source === 'runtimeTurns'
          ? [{ id: 'turn-1', status: 'done', items: [{ id: 'user-1', type: 'user_message', message }] }]
          : undefined,
    })

    expect(page.messages[0]?.attachments).toMatchObject([
      { id: -1, mime_type: 'application/octet-stream', file_extension: '.pdf', local_path: documentPath },
      { id: -2, mime_type: 'application/octet-stream', file_extension: '.PNG' },
      { id: -3, mime_type: 'image/jpeg', file_extension: '.jpeg' },
    ])
  }
)

describe('transcript page coverage', () => {
  it('uses the reported bounds without inspecting message indexes', () => {
    const page = projectRuntimePaneTranscript(tail)
    expect(
      transcriptRangeFromPage({
        ...page,
        rangeStart: 10,
        rangeEnd: 20,
        get messages(): never {
          throw new Error('Messages must not be inspected for an explicitly bounded page')
        },
      })
    ).toEqual([{ start: 10, end: 20 }])
  })

  it('derives bounds from a large legacy page without overflowing the call stack', () => {
    const page = projectRuntimePaneTranscript(tail)
    const message: (typeof page.messages)[number] = {
      id: 'history',
      role: 'user',
      status: 'done',
      content: '',
      createdAt: '',
      runtimeMessageIndex: 10,
    }
    const messages = Array<(typeof page.messages)[number]>(200_000).fill(message)
    messages[0] = { ...message, runtimeMessageIndex: 30 }
    messages[messages.length - 1] = { ...message, runtimeMessageIndex: 2 }
    expect(transcriptRangeFromPage({ ...page, messages })).toEqual([{ start: 2, end: 31 }])
  })
})
