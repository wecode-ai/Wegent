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

function finishTransition(node: HTMLElement, propertyName = 'opacity') {
  const event = new Event('transitionend', { bubbles: true })
  Object.defineProperty(event, 'propertyName', { value: propertyName })
  node.querySelector('[data-testid="message-hover-actions"]')!.dispatchEvent(event)
}

it('retains feedback until hiding and ignores late copies from an earlier hover', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  const root = createRoot(node)
  const message = { content: 'Hello', createdAt: '' } as WorkbenchMessage
  const show = (visible: boolean) =>
    root.render(<MessageHoverActions message={message} align="left" visible={visible} />)
  const copied = () => Boolean(node.querySelector('[data-testid="copy-message-success-icon"]'))
  const copy = () =>
    node.querySelector<HTMLButtonElement>('[data-testid="copy-message-button"]')!.click()
  try {
    await act(async () => show(true))
    await act(async () => copy())
    expect(copied()).toBe(true)
    await act(async () => copy())
    act(() => finishTransition(node))
    expect(copied()).toBe(true)
    await act(async () => show(false))
    act(() => finishTransition(node, 'transform'))
    expect(copied()).toBe(true)
    act(() => finishTransition(node))
    expect(copied()).toBe(false)

    await act(async () => show(true))
    let resolveCopy!: () => void
    copyText.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveCopy = resolve
        })
    )
    await act(async () => copy())
    await act(async () => show(false))
    act(() => finishTransition(node))
    await act(async () => resolveCopy())
    expect(copied()).toBe(false)
    await act(async () => show(true))
    expect(copied()).toBe(false)

    let rejectCopy!: (error: Error) => void
    copyText.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectCopy = reject
        })
    )
    await act(async () => copy())
    await act(async () => show(false))
    await act(async () => show(true))
    await act(async () => rejectCopy(new Error('Clipboard unavailable')))
    expect(node.querySelector('[data-testid="copy-message-failure-icon"]')).toBeNull()
    await act(async () => copy())
    expect(copied()).toBe(true)
  } finally {
    await act(async () => root.unmount())
  }
})

it('keeps keyboard copy feedback through focus fade-in and resets it when focus leaves', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const message = { content: 'Hello', createdAt: '' } as WorkbenchMessage
  try {
    act(() => root.render(<MessageHoverActions message={message} align="left" visible={false} />))
    const button = node.querySelector<HTMLButtonElement>('[data-testid="copy-message-button"]')!
    act(() => button.focus())
    await act(async () => button.click())
    act(() => finishTransition(node))
    expect(button.getAttribute('aria-label')).toBe('message_actions.copied')
    act(() => root.render(<MessageHoverActions message={message} align="left" visible />))
    expect(button.getAttribute('aria-label')).toBe('message_actions.copied')
    act(() => root.render(<MessageHoverActions message={message} align="left" visible={false} />))
    act(() => button.blur())
    act(() => finishTransition(node))
    expect(button.getAttribute('aria-label')).toBe('message_actions.copy_message')
  } finally {
    act(() => root.unmount())
    node.remove()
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
    copyText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
    await act(async () => copy())
    expect(node.querySelector('[data-testid="copy-message-failure-icon"]')).not.toBeNull()
    expect(node.querySelector('[data-testid="copy-message-success-icon"]')).toBeNull()
    expect(onOutputAction).toHaveBeenCalledTimes(1)
    await act(async () => render('user'))
    await act(async () => copy())
    expect(node.querySelector('[data-testid="copy-message-success-icon"]')).not.toBeNull()
    expect(onOutputAction).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => root.unmount())
  }
})
