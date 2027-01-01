import { expect, it, vi } from 'vitest'
import { retainedIssueComment } from './retainedIssueComments'

it('keeps one comment while the same Issue is still open elsewhere', () => {
  const scope = 'account:shared'
  const { draft } = retainedIssueComment(scope)
  const closeFirst = draft.subscribe(vi.fn())
  const closeSecond = retainedIssueComment(scope).draft.subscribe(vi.fn())

  closeSecond()
  closeSecond()
  draft.setDraft('Typed after the other view closed')
  closeFirst()

  expect(retainedIssueComment(scope).draft.getSnapshot().draft).toBe(
    'Typed after the other view closed'
  )
})
