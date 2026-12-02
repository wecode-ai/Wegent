// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MessageHoverActions } from './MessageHoverActions'
import { ToolInteractionServicesProvider } from './ToolInteractionServices'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'

const { copyText } = vi.hoisted(() => ({ copyText: vi.fn(async () => {}) }))
vi.mock('../markdown/MarkdownServices', () => ({
  useMarkdownServices: () => ({ copyText }),
}))
vi.mock('./ConversationTranslation', () => ({
  useConversationTranslation: () => ({ t: (key: string) => key }),
}))

it('retains repeated-copy feedback until an actual hide transition completes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  const root = createRoot(node)
  const message = { content: 'Hello', createdAt: '' } as WorkbenchMessage
  const show = (visible: boolean) =>
    root.render(<MessageHoverActions message={message} align="left" visible={visible} />)
  const copied = () => Boolean(node.querySelector('[data-testid="copy-message-success-icon"]'))
  const transition = (propertyName: string) => {
    const event = new Event('transitionend', { bubbles: true })
    Object.defineProperty(event, 'propertyName', { value: propertyName })
    node.querySelector('[data-testid="message-hover-actions"]')!.dispatchEvent(event)
  }
  const copy = () =>
    node.querySelector<HTMLButtonElement>('[data-testid="copy-message-button"]')!.click()
  try {
    await act(async () => show(true))
    await act(async () => copy())
    expect(copied()).toBe(true)
    await act(async () => copy())
    act(() => transition('opacity'))
    expect(copied()).toBe(true)
    await act(async () => show(false))
    act(() => transition('transform'))
    expect(copied()).toBe(true)
    act(() => transition('opacity'))
    expect(copied()).toBe(false)
    await act(async () => copy())
    expect(copied()).toBe(true)
    act(() => transition('opacity'))
    expect(copied()).toBe(false)
  } finally {
    await act(async () => root.unmount())
  }
})

it('reports copying a completed assistant reply only after the clipboard write succeeds', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  const root = createRoot(node)
  const onOutputAction = vi.fn()
  const message: WorkbenchMessage = {
    id: 'message',
    role: 'assistant',
    status: 'done',
    content: 'Hello',
    createdAt: '',
  }
  const render = (role: WorkbenchMessage['role']) =>
    root.render(
      <ToolInteractionServicesProvider value={{ onOutputAction }}>
        <MessageHoverActions message={{ ...message, role }} align="left" visible />
      </ToolInteractionServicesProvider>
    )
  const copy = () =>
    node.querySelector<HTMLButtonElement>('[data-testid="copy-message-button"]')!.click()
  let resolveCopy!: () => void
  copyText.mockImplementationOnce(
    () =>
      new Promise<void>(resolve => {
        resolveCopy = resolve
      })
  )

  try {
    await act(async () => render('assistant'))
    await act(async () => copy())
    expect(onOutputAction).not.toHaveBeenCalled()
    await act(async () => resolveCopy())
    expect(onOutputAction).toHaveBeenCalledExactlyOnceWith('copy', 'assistant_message')
    await act(async () => render('user'))
    await act(async () => copy())
    expect(onOutputAction).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => root.unmount())
  }
})
