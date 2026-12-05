import { describe, expect, it } from 'vitest'
import { issueMessageMarkdownForCopy } from './issueMessageCopy'

describe('issueMessageMarkdownForCopy', () => {
  it('returns an agent reply without changing its Markdown', () => {
    const content = '## Review\n\n```ts\nconst ready = true\n```'
    expect(issueMessageMarkdownForCopy({ sender: { type: 'agent' }, content })).toBe(content)
  })

  it('does not offer empty replies', () => {
    expect(issueMessageMarkdownForCopy({ sender: { type: 'agent' }, content: ' \n ' })).toBeNull()
  })

  it('does not offer user comments or execution events', () => {
    expect(
      issueMessageMarkdownForCopy({ sender: { type: 'user' }, content: 'Question' })
    ).toBeNull()
    expect(
      issueMessageMarkdownForCopy({ sender: { type: 'agent' }, content: 'Event' }, true)
    ).toBeNull()
  })
})
