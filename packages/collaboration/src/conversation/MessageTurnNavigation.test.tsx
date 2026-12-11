// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import { MessageTurnNavigation } from './MessageTurnNavigation'

it('keeps a loaded turn visible and requests older navigation when the rail receives focus', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const scrollRef = createRef<HTMLDivElement>()
  const contentRef = createRef<HTMLDivElement>()
  const request = vi.fn()
  try {
    act(() =>
      root.render(
        <div ref={scrollRef}>
          <div ref={contentRef} />
          <MessageTurnNavigation
            translate={createCollaborationTranslator('en')}
            messages={[{ id: 'latest-prompt', role: 'user', content: 'Latest question' }]}
            scrollRef={scrollRef}
            contentRef={contentRef}
            onRequestTurnNavigation={request}
          />
        </div>
      )
    )

    expect(request).not.toHaveBeenCalled()
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const marker = container.querySelector<HTMLButtonElement>(
      '[data-testid="message-turn-navigation-marker"]'
    )
    expect(marker).not.toBeNull()
    act(() => marker?.focus())
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
