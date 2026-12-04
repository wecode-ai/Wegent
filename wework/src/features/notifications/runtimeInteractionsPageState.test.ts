import { expect, it } from 'vitest'
import { createRuntimeInteractionsPageState } from './runtimeInteractionsPageState'

it('keeps the open Issue preview across queue reordering and selects a replacement on removal', () => {
  const page = createRuntimeInteractionsPageState(null, true)
  const observe = (projectIds: string[]) =>
    page.observe({
      owner: 'pending-page',
      active: true,
      twoPanes: true,
      projectIds: new Set(projectIds),
      interactions: null,
    })
  const first = observe(['reading'])
  const releaseFirst = first.subscribe(() => {})
  expect(first.getSnapshot().previewId).toBe('reading')

  releaseFirst()
  const updated = observe(['newer', 'reading'])
  const releaseUpdated = updated.subscribe(() => {})
  expect(updated.getSnapshot().previewId).toBe('reading')

  releaseUpdated()
  expect(observe(['newer']).getSnapshot().previewId).toBe('newer')
})
