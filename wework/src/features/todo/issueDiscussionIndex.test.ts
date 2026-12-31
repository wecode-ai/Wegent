import { act, renderHook } from '@testing-library/react'
import {
  collapsedIssueActivity,
  useIssueDiscussionNavigation,
  type IssueActivity,
} from '@wegent/collaboration'
import { expect, test } from 'vitest'
import {
  indexIssueDiscussion,
  projectDiscussionRows,
} from '@wegent/collaboration/issue-detail/issueDiscussionIndex'

type Discussion = Extract<IssueActivity, { kind: 'comment' }>
function card(
  id: string,
  position: number,
  messages: Array<[number, string, boolean?]>
): Discussion {
  const [root, ...replies] = messages.map(([sequenceNumber, senderId, mentioned], i) => ({
    messageId: i === 0 ? id : id + '-' + i,
    sequenceNumber,
    sender: { type: 'user', id: senderId, name: senderId },
    metadata: { mentions: mentioned ? [{ type: 'user', id: 'me' }] : [] },
  }))
  return { kind: 'comment', at: '', index: position, card: { root, replies } } as Discussion
}

test('selects unread threads in timeline order without replacing unchanged structural groups', () => {
  const early = card('early', 0, [
    [1, 'me'],
    [9, 'other', true],
  ])
  const middle = card('middle', 1, [[4, 'other']])
  const last = card('last', 2, [
    [6, 'third'],
    [11, 'me'],
  ])
  const index = indexIssueDiscussion([early, middle, last], new Set(['me']))
  const { groups } = index
  const all = groups.all
  const mentions = groups.mentions
  expect(index.unreadMessageCount(0)).toBe(3)
  expect(groups.firstUnread(4)).toBe(early)
  expect(index.unreadMessageCount(4)).toBe(2)
  const unread = groups.unreadAt(4)
  expect(unread).toEqual([early, last])
  expect(groups.unreadAt(5)).toBe(unread)
  expect(groups.unreadAt(6)).toEqual([early])
  expect(index.byAuthor.get('user:other')?.unreadAt(4)).toEqual([early])
  expect(index.byAuthor.get('user:me')?.unreadAt(4)).toEqual([early, last])
  expect(groups.firstUnread(9)).toBeUndefined()
  expect(index.unreadMessageCount(9)).toBe(0)
  expect(groups.unreadAt(9)).toEqual([])
  expect(groups.all).toBe(all)
  expect(groups.mentions).toBe(mentions)
  expect(mentions).toEqual([early])
  expect(index.latestSequence).toBe(11)
})

test('streams only the visible body without moving the row or copying runtime access', () => {
  const early = card('early', 0, [[1, 'other', true]])
  const later = card('later', 1, [[4, 'third']])
  const index = indexIssueDiscussion([early, later], new Set(['me']))
  const rows = collapsedIssueActivity(index.groups.all, false)
  const live = projectDiscussionRows(
    rows,
    [
      later.card.root,
      {
        ...early.card.root,
        updatedAt: '2026-12-01T00:00:10Z',
        content: 'new content',
        runtimeAddress: { deviceId: 'other', taskId: 'private' },
      },
    ],
    new Map([['early', 1]])
  )
  expect(live[0]).toEqual({
    kind: 'activity',
    activity: {
      ...early,
      card: {
        ...early.card,
        root: { ...early.card.root, content: 'new content', updatedAt: '2026-12-01T00:00:10Z' },
      },
    },
  })
  expect(live[1]).toBe(rows[1])
  expect(index.unreadMessageCount(1)).toBe(1)
  expect(index.byAuthor.get('user:other')?.all).toEqual([early])
})

test('resolves out-of-order reply chains independently of filters and missing parents', () => {
  const original = card('root', 0, [[1, 'me']])
  const nested = card('nested', 1, [[2, 'third', true]])
  const reply = card('reply', 2, [[3, 'other']])
  const unrelated = card('unrelated', 3, [[4, 'third']])
  nested.card.root.replyToMessageId = 'reply'
  reply.card.root.replyToMessageId = 'root'
  const index = indexIssueDiscussion([original, nested, reply, unrelated], new Set(['me']))
  expect(index.groups.mentions).toEqual([nested])
  expect(index.threadFor('nested')).toEqual([original, nested, reply])
  expect(index.threadFor('root')).toBe(index.threadFor('nested'))
  expect(index.threadFor('unrelated')).toBeUndefined()

  const orphan = indexIssueDiscussion([nested, unrelated], new Set())
  expect(orphan.threadFor('nested')).toBeUndefined()
  expect(orphan.contains('reply')).toBe(false)
})

test('a late comment acknowledgement cannot override navigation during upload', () => {
  const parent = card('original', 0, [[1, 'other']])
  const reply = card('reply', 1, [[2, 'other']])
  reply.card.root.replyToMessageId = 'original'
  const sent = card('sent', 2, [[3, 'me']])
  const index = indexIssueDiscussion([parent, reply, sent], new Set(['me']))
  const { result } = renderHook(() => useIssueDiscussionNavigation('issue', index))
  act(() => result.current.open('reply'))
  const acknowledge = result.current.revealNewComment
  act(() => result.current.threadBack!.onClick())
  act(() => result.current.selectMode('unread'))
  act(() => acknowledge(sent.card.root))
  expect(result.current.mode).toBe('unread')
  expect(result.current.jump).toBeNull()
})

test('returning to a deep reply preserves expansion only inside its conversation', () => {
  const comments = Array.from({ length: 4096 }, (_, i) => {
    const comment = card(String(i), i, [[i + 1, 'other']])
    if (i > 0) comment.card.root.rootMessageId = '0'
    return comment
  })
  const index = indexIssueDiscussion(comments, new Set())
  const { result } = renderHook(() => useIssueDiscussionNavigation('issue', index))
  const visible = () => {
    const { thread, threadExpanded, jump } = result.current
    return collapsedIssueActivity(thread ?? index.groups.all, threadExpanded, jump?.id)
  }
  act(() => result.current.open('2048'))
  act(() => result.current.expandThread())
  act(() => result.current.quote('1024', '0'))
  act(() => result.current.returnToSource())
  expect(visible()).toHaveLength(comments.length)
  act(() => result.current.threadBack!.onClick())
  const feed = visible()
  expect(feed.some(row => row.kind === 'collapsed')).toBe(true)
  expect(feed).toContainEqual({ kind: 'activity', activity: comments[2048] })
})
