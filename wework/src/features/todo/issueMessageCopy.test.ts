import { describe, expect, it } from 'vitest'
import { issueMessageActionLayout, issueMessageMarkdownForCopy } from './issueMessageCopy'

describe('issueMessageMarkdownForCopy', () => {
  const agentReply = {
    sender: { type: 'agent' as const, id: 'agent', name: 'Agent' },
    status: 'completed' as const,
    metadata: {},
  }

  it('copies the public result that the Issue displays instead of compatibility text', () => {
    const published = '## Published result\n\n- **Complete**'
    expect(
      issueMessageMarkdownForCopy({
        ...agentReply,
        content: 'Compatibility text',
        metadata: { public_execution_reply: published },
      })
    ).toBe(published)
    expect(
      issueMessageMarkdownForCopy({
        ...agentReply,
        content: 'Compatibility text',
        metadata: { public_execution_reply: '' },
      })
    ).toBeNull()
  })

  it('returns an agent reply without changing its Markdown', () => {
    const content = '## Review\n\n```ts\nconst ready = true\n```'
    expect(issueMessageMarkdownForCopy({ ...agentReply, content })).toBe(content)
  })

  it('does not offer empty replies', () => {
    expect(issueMessageMarkdownForCopy({ ...agentReply, content: ' \n ' })).toBeNull()
  })

  it('returns non-empty user comments and excludes execution events', () => {
    expect(
      issueMessageMarkdownForCopy({
        ...agentReply,
        sender: { ...agentReply.sender, type: 'user' },
        content: 'Question',
      })
    ).toBe('Question')
    expect(issueMessageMarkdownForCopy({ ...agentReply, content: 'Event' }, true)).toBeNull()
  })
})

describe('issueMessageActionLayout', () => {
  it('keeps a child action for user replies when they are not copyable', () => {
    expect(
      issueMessageActionLayout({
        eventOnly: false,
        isRoot: false,
        issueTimeline: true,
        markdown: null,
      })
    ).toEqual({
      showInlineActions: true,
      showInlineCopy: false,
      showInlineChildAction: true,
    })
  })

  it('copies both agent roots and replies in modal presentation', () => {
    for (const isRoot of [true, false]) {
      expect(
        issueMessageActionLayout({
          eventOnly: false,
          isRoot,
          issueTimeline: false,
          markdown: 'Reply',
        })
      ).toMatchObject({ showInlineActions: true, showInlineCopy: true })
    }
  })

  it('uses only the card row for a root agent reply in timeline presentation', () => {
    expect(
      issueMessageActionLayout({
        eventOnly: false,
        isRoot: true,
        issueTimeline: true,
        markdown: 'Reply',
      })
    ).toEqual({
      showInlineActions: false,
      showInlineCopy: false,
      showInlineChildAction: false,
    })
  })

  it('excludes execution events from every action row', () => {
    expect(
      issueMessageActionLayout({
        eventOnly: true,
        isRoot: false,
        issueTimeline: false,
        markdown: 'Event',
      })
    ).toEqual({
      showInlineActions: false,
      showInlineCopy: false,
      showInlineChildAction: false,
    })
  })
})
