import type { IssueActivity } from '@wegent/collaboration'
import { expect, test } from 'vitest'
import { indexIssueDiscussion } from './issueDiscussionIndex'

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
