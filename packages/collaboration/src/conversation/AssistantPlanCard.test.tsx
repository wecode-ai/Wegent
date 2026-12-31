// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AssistantPlanCard } from './AssistantPlanCard'
import { ConversationTranslationProvider } from './ConversationTranslation'
import { createCollaborationTranslator } from '../i18n'
import { CollaborationTheme } from '../theme'

let clipboard: PropertyDescriptor | undefined
const writeText = vi.fn(async () => {})
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})
afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  writeText.mockClear()
  vi.useRealTimers()
})

const view = setupTestRoot('sync')

test('copy feedback expires after its original interval even when copied again', async () => {
  await view.render(
    <CollaborationTheme mode="light">
      <ConversationTranslationProvider translate={createCollaborationTranslator('en')}>
        <AssistantPlanCard content="Implementation plan" />
      </ConversationTranslationProvider>
    </CollaborationTheme>
  )
  const copy = view.queryByTestId<HTMLButtonElement>('assistant-plan-copy-button')!
  await act(async () => copy.click())
  expect(view.queryByTestId('assistant-plan-copy-success')).not.toBeNull()
  act(() => vi.advanceTimersByTime(1000))
  await act(async () => copy.click())
  expect(writeText).toHaveBeenCalledTimes(2)
  expect(writeText).toHaveBeenLastCalledWith('Implementation plan')
  act(() => vi.advanceTimersByTime(399))
  expect(view.queryByTestId('assistant-plan-copy-success')).not.toBeNull()
  act(() => vi.advanceTimersByTime(1))
  expect(view.queryByTestId('assistant-plan-copy-success')).toBeNull()
})
