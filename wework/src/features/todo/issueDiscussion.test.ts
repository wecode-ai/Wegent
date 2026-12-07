import type { ProjectChatMessage } from '@wegent/chat-core'
import type { IssueActivity } from '@wegent/collaboration'
import { describe, expect, it } from 'vitest'
import { issueDiscussion } from './issueDiscussion'

const at = '2026-11-12T08:00:00Z'
function comment(id: string, sequenceNumber: number, sender: string): ProjectChatMessage {
  return {
    messageId: id,
    sequenceNumber,
    projectId: 'release',
    sender: { type: 'user', id: sender, name: sender },
    type: 'text',
    content: '@Lin',
    metadata: {},
    status: 'completed',
    createdAt: at,
    updatedAt: at,
  }
}

describe('issue discussion', () => {
  it('keeps the whole matching thread and uses structured mentions and the saved read cursor', () => {
    const root = comment('root', 2, 'Alex')
    const reply = {
      ...comment('reply', 3, 'Sam'),
      metadata: { mentions: [{ type: 'user', id: 'Lin', label: 'Lin' }] },
    }
    const own = comment('own', 4, 'Lin')
    const creation = { kind: 'created' as const, at, index: -1 }
    const thread = { kind: 'comment' as const, at, index: 0, card: { root, replies: [reply, own] } }
    const entries: IssueActivity[] = [creation, thread]
    const filtered = issueDiscussion(entries, 2, new Set(['Lin']), 'mentions', 'user:Sam')

    expect(filtered.comments).toEqual([thread])
    expect(filtered.history).toEqual([creation])
    expect([...filtered.mentionedMessageIds]).toEqual(['reply'])
    expect([...filtered.unreadMessageIds]).toEqual(['reply'])
    expect(filtered.firstUnreadRootId).toBe('root')
    expect(issueDiscussion(entries, 2, new Set(['Lin']), 'mentions', 'user:Alex').comments).toEqual(
      []
    )
  })

  it('shows no unread messages when the visit has no read-sequence baseline', () => {
    const root = comment('root', 4, 'Alex')
    const entries: IssueActivity[] = [
      { kind: 'comment', at, index: 0, card: { root, replies: [] } },
    ]
    const discussion = issueDiscussion(entries, null, new Set(['Lin']), 'unread', 'all')
    expect(discussion.comments).toEqual([])
    expect(discussion.unreadMessageIds.size).toBe(0)
    expect(discussion.firstUnreadRootId).toBeNull()
  })
})
