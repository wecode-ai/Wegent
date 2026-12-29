import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import {
  conversationExecutionTools,
  conversationToolSetup,
  type ConversationExecutionTool,
} from '@/features/workbench/runtimeModelSelection'
import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { WorkbenchHarnessSelector } from './WorkbenchHarnessSelector'

test('horizontal gestures select one agent, keep the picker open and reach overflow agents', () => {
  const tools: ConversationExecutionTool[] = Array.from({ length: 12 }, (_, i) => ({
    id: 'acp:example-' + i,
    label: 'Example ' + i,
    runtime: 'acp',
    models: [],
    preferredModel: null,
  }))
  const select = vi.fn()
  const close = vi.fn()
  const picker = (index: number) => (
    <WorkbenchHarnessSelector
      conversationTools={tools}
      setup={{ antigravity: false, openCode: true, claudeCode: false }}
      nativeFallbackRuntimes={new Set(['acp'])}
      selectedToolId={tools[index].id}
      onConversationToolChange={select}
      closeParent={close}
    >
      <button type="button" data-testid="example-model">
        Model option
      </button>
    </WorkbenchHarnessSelector>
  )
  const { rerender } = render(picker(0))
  const strip = screen.getByTestId('workbench-agent-tabs')
  Object.defineProperty(strip, 'clientWidth', { value: 275 })
  const swipe = (time: number, deltaX: number, deltaY = 0) => {
    const event = createEvent.wheel(strip, { deltaX, deltaY, cancelable: true })
    Object.defineProperty(event, 'timeStamp', { value: time })
    return fireEvent(strip, event)
  }
  expect(swipe(0, 2, 80)).toBe(true)
  swipe(10, 16)
  expect(select).not.toHaveBeenCalled()
  swipe(20, 24)
  expect(select).toHaveBeenCalledWith(tools[1])
  rerender(picker(1))
  expect(swipe(40, 90)).toBe(true)
  expect(select).toHaveBeenCalledTimes(1)
  swipe(50, -80)
  expect(select).toHaveBeenLastCalledWith(tools[0])
  rerender(picker(0))
  fireEvent.scroll(strip, { target: { scrollLeft: 810 } })
  expect(screen.queryByText('Example 0')).toBeNull()
  expect(swipe(260, 90)).toBe(true)
  expect(select).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('Example 10'))
  expect(select).toHaveBeenLastCalledWith(tools[10])
  rerender(picker(10))
  fireEvent.click(screen.getByText('Example 11'))
  expect(select).toHaveBeenLastCalledWith(tools[11])
  rerender(picker(11))
  const model = screen.getByRole('button', { name: 'Model option' })
  swipe(300, 90)
  expect(screen.getByRole('button', { name: 'Model option' })).toBe(model)
  expect(screen.queryByTestId('workbench-harness-setup-opencode')).toBeNull()
  expect(select).toHaveBeenCalledTimes(4)
  swipe(600, -90)
  expect(select).toHaveBeenCalledTimes(5)
  expect(select).toHaveBeenLastCalledWith(tools[10])
  expect(close).not.toHaveBeenCalled()
})

test('only usable agents appear as the inventory changes, including managed access without login', () => {
  const select = vi.fn()
  const picker = (managed: boolean, selectedToolId = 'codex') => {
    const tools = conversationExecutionTools(
      [
        {
          name: 'managed',
          type: 'runtime',
          runtime: { family: 'acp' },
          config: { providerInstanceId: 'antigravity', weworkAntigravityModel: 'managed' },
        },
      ],
      [
        { id: 'codex', label: 'Codex', runtime: 'codex', available: true },
        {
          id: 'antigravity',
          label: 'Antigravity',
          runtime: 'acp',
          available: false,
          managed_model_available: managed,
        },
        { id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: false },
      ],
      true
    )
    return (
      <WorkbenchHarnessSelector
        conversationTools={[...tools.values()]}
        setup={conversationToolSetup(tools)}
        nativeFallbackRuntimes={new Set(['codex'])}
        selectedToolId={selectedToolId}
        onConversationToolChange={select}
        closeParent={vi.fn()}
      >
        <button type="button">Choose model</button>
      </WorkbenchHarnessSelector>
    )
  }
  const { rerender } = render(picker(false))
  const model = screen.getByRole('button', { name: 'Choose model' })
  for (let cycle = 0; cycle < 2; cycle++) {
    expect(screen.queryByTestId('workbench-agent-tabs')).toBeNull()
    expect(screen.getAllByRole('button')).toEqual([model])
    rerender(picker(true))
    expect(screen.getByText('Antigravity')).toBeTruthy()
    expect(screen.getByText('Codex')).toBeTruthy()
    expect(screen.queryByText('Claude Code')).toBeNull()
    expect(screen.queryByText('OpenCode')).toBeNull()
    expect(screen.queryByTestId('workbench-harness-setup-antigravity')).toBeNull()
    rerender(picker(false))
  }
  rerender(picker(false, providerExecutionToolId('antigravity')))
  expect(screen.queryByTestId('workbench-agent-tabs')).toBeNull()
  expect(select).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Choose model' })).toBeNull()
  fireEvent.click(screen.getByText('Codex'))
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 'codex' }))
  rerender(picker(false))
  expect(screen.getByRole('button', { name: 'Choose model' })).toBeTruthy()
})

test('a drag survives an inventory refresh only if the target is still the same agent', () => {
  const select = vi.fn()
  const picker = (id: string) => (
    <WorkbenchHarnessSelector
      conversationTools={[
        { id: 'codex', label: 'Codex', runtime: 'codex', models: [], preferredModel: null },
      ]}
      nativeFallbackRuntimes={new Set(['codex'])}
      boundAgentTab={{ id, label: 'Antigravity', runtime: 'acp', models: [], preferredModel: null }}
      selectedToolId="codex"
      onConversationToolChange={select}
      closeParent={vi.fn()}
    />
  )
  const original = providerExecutionToolId('antigravity')
  const { rerender } = render(picker(original))
  const strip = screen.getByTestId('workbench-agent-tabs')
  const bounds = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 100, 32))
  try {
    const dragThroughRefresh = (next: string) => {
      const pointer = { pointerId: 1, isPrimary: true, button: 0 }
      fireEvent.pointerDown(screen.getByText('Codex'), { ...pointer, clientX: 50 })
      rerender(picker(next))
      fireEvent.pointerUp(strip, { ...pointer, clientX: 150 })
    }
    dragThroughRefresh(original)
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: original }))
    dragThroughRefresh(providerExecutionToolId('antigravity_app'))
    expect(select).toHaveBeenCalledTimes(1)
  } finally {
    bounds.mockRestore()
  }
})
