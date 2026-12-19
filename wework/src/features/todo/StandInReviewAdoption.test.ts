import { expect, test } from 'vitest'
import { standInReviewCandidate, standInReviewSummary } from './standInReviewText'

test('a complete candidate can replace and delete original duties without saving report evidence', () => {
  const report = [
    '## Review',
    '```stand-in-duties',
    'Check the release commit before replying.',
    '## Escalation',
    'Ask the assigned owner.',
    '```',
    '## Evidence',
    'This section describes a past incident.',
  ].join('\n')
  expect(standInReviewCandidate(report, 'Always reply immediately.')).toBe(
    'Check the release commit before replying.\n## Escalation\nAsk the assigned owner.'
  )
})

test('an earlier additions-only report preserves the original duties in its editable candidate', () => {
  expect(
    standInReviewCandidate(
      '## 候选职责改动\n核对构建来源。\n\n## 回放证据\n一次历史回复。',
      '有人接手时停止回复。'
    )
  ).toBe('有人接手时停止回复。\n\n核对构建来源。')
})

test('a patch resolves against one baseline and ambiguous or overlapping edits cannot be applied', () => {
  const patch = (edits: Array<{ before: string; after: string }>) =>
    ['```stand-in-patch', JSON.stringify(edits), '```'].join('\n')
  const replace = { before: 'one', after: 'two' }
  expect(
    standInReviewCandidate(patch([replace, { before: ' three', after: '' }]), 'one three')
  ).toBe('two')
  expect(standInReviewCandidate(patch([replace]), 'one one')).toBeNull()
  expect(standInReviewCandidate(patch([replace, { before: 'ne', after: '' }]), 'one')).toBeNull()
})

test('structured edits stay out of the report while streaming and after the fence closes', () => {
  const prefix = 'Review\n\n```stand-in-patch\n[{"before":"old"'
  expect(standInReviewSummary(prefix)).toBe('Review')
  const report = prefix + ',"after":"new"}]\n```\n## Evidence\nObserved case.'
  expect(standInReviewSummary(report)).toMatch(/^Review\s+## Evidence\nObserved case\.$/)
})
