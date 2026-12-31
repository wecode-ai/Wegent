import { expect, test } from 'vitest'
import { createTurnLookup, buildUserTurnsForNavigation, hasStableAssistantPreview } from './turnNavigationUtils'

test('does not restore raw native visualization previews over loaded prose', () => {
  const content = 'visualize{"path":"/tmp/chart.html"}'
  const messages = [
    { id: 'user', role: 'user', content: 'Show chart', turnId: 'turn' },
    { id: 'answer', role: 'assistant', content, turnId: 'turn' },
  ]
  expect(buildUserTurnsForNavigation(messages)[0].responsePreview).toBe('')
  expect(buildUserTurnsForNavigation(messages, [{
    id: 'user', turnId: 'turn', turnIndex: 0, messageIndex: 0,
    promptPreview: 'Show chart', responsePreview: content,
  }])[0].responsePreview).toBe('')
})

test('only freezes a truncated response preview that cannot change on append', () => {
  const prose = 'Task progress '.repeat(20)
  const row = { content: prose }
  expect(hasStableAssistantPreview(row, prose + 'next')).toBe(true)
  expect(hasStableAssistantPreview(row, 'Revised ' + prose)).toBe(false)
  row.content = 'Revised ' + prose
  expect(hasStableAssistantPreview(row, prose)).toBe(false)
  const short = 'First' + ' '.repeat(100)
  expect(hasStableAssistantPreview({ content: short }, short + 'page')).toBe(false)
  const partial = 'First\nvisualize{"path":"' + 'a'.repeat(100)
  expect(hasStableAssistantPreview({ content: partial }, partial + '.html"}')).toBe(false)
})

test('keeps positional ownership within the ordered prefix and isolates replacement history', () => {
  const turns = buildUserTurnsForNavigation([2, 9, 4].map(index => ({
    id: String(index), role: 'user', content: 'question', turnId: String(index),
    runtimeMessageIndex: index,
  })))
  const row = { id: 'reply', role: 'assistant' as const, content: '', runtimeMessageIndex: 6 }
  const first = createTurnLookup(turns, [row])
  expect(first.resolve(row.id)?.id).toBe('2')
  expect(createTurnLookup(turns, [{ ...row, turnId: '4' }]).resolve(row.id)?.id).toBe('4')
  expect(createTurnLookup(turns, [{ ...row, turnId: 'missing' }]).resolve(row.id)).toBeNull()
  expect(first.resolve(row.id)?.id).toBe('2')
})
