// @vitest-environment jsdom

import type { ProjectChatMessage } from '@wegent/chat-core'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import { IssueActivityMarkdown } from './IssueActivityMarkdown'
import { IssueChatMessage } from './IssueChatMessage'
import {
  mentionsCoverTargets,
  splitPlainTextMentions,
  type CommentMentionTarget,
} from './issueCommentMentionHighlight'

describe('issueCommentMentionHighlight', () => {
  const mentions: CommentMentionTarget[] = [
    { type: 'user', id: '1', label: 'alex' },
    { type: 'user', id: '2', label: 'alex_chen' },
    { type: 'agent', id: 'bot-1', label: 'reviewer' },
    { type: 'user', id: '3', label: '李明' },
    { type: 'user', id: 'id)evil', label: 'tricky' },
    { type: 'user', id: '4', label: 'a|b' },
  ]

  let container: HTMLDivElement
  let root: Root
  const originalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    globalThis.ResizeObserver = originalResizeObserver
  })

  it('splits plain text mentions while skipping bare URLs, emails, and partial identifiers', () => {
    expect(
      splitPlainTextMentions(
        '@alex 你好 https://example.com/@alex/pr www.example.com/@alex user@alex.com @alex2 @alex_chen',
        mentions
      )
    ).toEqual([
      { text: '@alex', mention: { type: 'user', id: '1', label: 'alex' } },
      {
        text: ' 你好 https://example.com/@alex/pr www.example.com/@alex user@alex.com @alex2 ',
      },
      { text: '@alex_chen', mention: { type: 'user', id: '2', label: 'alex_chen' } },
    ])
  })

  it('skips mixed-case URLs and selects the longest mention with a valid boundary', () => {
    const targets = [...mentions, { type: 'user' as const, id: 'smith', label: 'alex smith' }]
    const text = 'HTTP://example.com/@alex Www.example.com/@alex @alex smith2 @alex smith!'
    expect(
      splitPlainTextMentions(text, targets)
        .filter(part => part.mention)
        .map(part => part.text)
    ).toEqual(['@alex', '@alex smith'])
  })

  it('renders highlighted mention spans across adversarial Markdown without corrupting images, links, tables, math, or code', async () => {
    const content = [
      'Urgent!@alex please check @alex_chen，以及 @李明请看一下 和 @reviewer 和 @tricky',
      'Skip user@alex.com @alex.com @alex2 foo@alex `@alex` https://example.com/@alex/pr www.example.com/@alex/pr [ping @alex](https://example.com).',
      'Formula $@alex + 1$ stays intact.',
      '',
      '| User | Status |',
      '| --- | --- |',
      '| @a|b | ok |',
      '',
      '```ts',
      'const mention = "@alex"',
      '```',
    ].join('\n')

    await act(async () => {
      root.render(<IssueActivityMarkdown content={content} mentions={mentions} />)
    })

    const chips = Array.from(container.querySelectorAll('.issue-comment-mention'))
    expect(chips.map(chip => chip.textContent)).toEqual([
      '@alex',
      '@alex_chen',
      '@李明',
      '@reviewer',
      '@tricky',
    ])
    expect(chips.map(chip => chip.getAttribute('data-mention-type'))).toEqual([
      'user',
      'user',
      'user',
      'agent',
      'user',
    ])
    // `!@alex` must stay text + mention span, never an `<img>`
    expect(container.querySelector('img')).toBeNull()
    // Underscores in `@alex_chen` must not become italics
    expect(container.querySelector('em')).toBeNull()
    // `id)evil` must not leak `evil)` into rendered text
    expect(container.textContent).not.toContain('evil)')
    // Inline code and fenced code stay untouched
    expect(Array.from(container.querySelectorAll('code')).map(el => el.textContent)).toEqual(
      expect.arrayContaining(['@alex', expect.stringContaining('const mention = "@alex"')])
    )
    // Existing markdown link and GFM autolinks remain intact
    const links = Array.from(container.querySelectorAll('a'))
    expect(links.some(link => link.getAttribute('href') === 'https://example.com')).toBe(true)
    expect(links.some(link => link.getAttribute('href') === 'http://www.example.com/@alex/pr')).toBe(
      true
    )
    // Table retains 2 columns in body row (pipe in label did not split or corrupt)
    expect(container.querySelectorAll('tbody tr td')).toHaveLength(2)
  })

  it('maintains stable hook order in IssueChatMessage when a manager message transitions from running to completed output', async () => {
    const translate = createCollaborationTranslator('zh-CN')
    const baseMessage: ProjectChatMessage = {
      messageId: 'mgr-1',
      sequenceNumber: 1,
      sender: { type: 'agent', id: 'mgr', name: 'Manager' },
      content: '',
      status: 'streaming',
      createdAt: '2026-12-08T10:00:00Z',
      updatedAt: '2026-12-08T10:00:00Z',
      metadata: {
        dispatch_role: 'manager',
        mentions: [{ type: 'user', id: '1', label: 'alex' }],
      },
    }

    await act(async () => {
      root.render(
        <IssueChatMessage
          message={baseMessage}
          mine={false}
          compact
          plain
          agentRole="manager"
          executionStatus="running"
          translate={translate}
          onOpenUrl={vi.fn()}
        />
      )
    })

    await act(async () => {
      root.render(
        <IssueChatMessage
          message={{
            ...baseMessage,
            content: '@alex 已完成本轮协调',
            status: 'completed',
          }}
          mine={false}
          compact
          plain
          agentRole="manager"
          executionStatus="succeeded"
          translate={translate}
          onOpenUrl={vi.fn()}
        />
      )
    })

    expect(container.querySelector('.issue-comment-mention')?.textContent).toBe('@alex')
  })

  it('requires type and id parity when reusing a shared mention target list and applies overlay mentions', () => {
    const shared: CommentMentionTarget[] = [{ type: 'user', id: '1', label: 'Alice' }]
    expect(mentionsCoverTargets(shared, [{ type: 'user', id: '1', label: 'Alice' }])).toBe(true)
    expect(mentionsCoverTargets(shared, [{ type: 'agent', id: 'bot-1', label: 'Alice' }])).toBe(
      false
    )
    expect(mentionsCoverTargets(shared, [{ type: 'user', id: '2', label: 'Alice' }])).toBe(false)

    const overlay: CommentMentionTarget[] = [
      { type: 'agent', id: 'bot-1', label: 'Alice' },
      { type: 'user', id: '99', label: 'FormerMember' },
    ]
    const parts = splitPlainTextMentions('请 @Alice 和 @FormerMember 复核', shared, overlay)
    expect(parts.filter(part => part.mention)).toEqual([
      { text: '@Alice', mention: { type: 'agent', id: 'bot-1', label: 'Alice' } },
      { text: '@FormerMember', mention: { type: 'user', id: '99', label: 'FormerMember' } },
    ])
  })
})
