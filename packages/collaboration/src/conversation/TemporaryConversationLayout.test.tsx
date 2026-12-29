// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { describe, expect, it } from 'vitest'
import { TemporaryConversationLayout } from './TemporaryConversationLayout'
import { createCollaborationTranslator } from '../i18n'

describe('shared temporary conversation layout', () => {
  const view = setupTestRoot()
  function render(count: number, showWorkbenchBackground = false, loading = false) {
    act(() =>
      view.root.render(
        <TemporaryConversationLayout
          messageCount={count}
          loading={loading}
          emptyStateText="暂无会话消息"
          showWorkbenchBackground={showWorkbenchBackground}
          translate={createCollaborationTranslator('zh-CN')}
          composer={<textarea defaultValue="保留草稿" />}
        >
          <div data-testid="message-area">消息区域</div>
        </TemporaryConversationLayout>
      )
    )
  }
  it('shows the PC empty state even when the host supplies a message-area element', () => {
    render(0)
    expect(view.container.textContent).toContain('暂无会话消息')
    expect(view.container.querySelector('[data-testid="message-area"]')).toBeNull()
    expect(view.container.querySelector('textarea')?.value).toBe('保留草稿')
  })
  it('replaces the empty state with messages without remounting the composer', () => {
    render(0)
    const input = view.container.querySelector('textarea')!
    input.value = '尚未发送'
    render(1)
    expect(view.container.textContent).not.toContain('暂无会话消息')
    expect(view.container.querySelector('[data-testid="message-area"]')).not.toBeNull()
    expect(view.container.querySelector('textarea')).toBe(input)
    expect(input.value).toBe('尚未发送')
  })
  it('reports an unfinished history read while cached messages remain visible', () => {
    render(1, false, true)
    const owner = view.container.querySelector('[data-testid="right-workspace-chat-panel"]')!
    expect(owner.getAttribute('aria-busy')).toBe('true')
    expect(view.container.querySelector('[data-testid="message-area"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="temporary-conversation-loading"]')).toBeNull()
    const input = view.container.querySelector('textarea')!
    render(1, false, false)
    expect(owner.getAttribute('aria-busy')).toBe('false')
    expect(view.container.querySelector('textarea')).toBe(input)
  })
  it('keeps the composer surface translucent when the workbench background is visible', () => {
    render(0, true)

    const composerShell = view.container.querySelector(
      '[data-testid="right-workspace-chat-composer-shell"]'
    )
    expect(composerShell?.className).toContain('bg-transparent')
    expect(composerShell?.className).not.toContain('bg-background')
  })
  it('reports pending history while cached messages remain visible', () => {
    render(1, false, true)
    const panel = view.container.querySelector('[data-testid="right-workspace-chat-panel"]')!
    const composer = view.container.querySelector('textarea')
    expect(panel.getAttribute('aria-busy')).toBe('true')
    expect(view.container.querySelector('[data-testid="message-area"]')).not.toBeNull()

    render(1)

    expect(panel.getAttribute('aria-busy')).toBe('false')
    expect(view.container.querySelector('textarea')).toBe(composer)
  })
  it('overlays the expanded top fade over messages without remounting the composer', () => {
    const renderExpanded = (options: {
      expanded?: boolean
      count: number
      bodyOverrideVisible?: boolean
      showWorkbenchBackground?: boolean
      composer?: boolean
      onRestoreConversation?: () => void
    }) => {
      act(() =>
        view.root.render(
          <TemporaryConversationLayout
            expanded={options.expanded ?? true}
            messageCount={options.count}
            bodyOverride={<div data-testid="starter-body">模板</div>}
            bodyOverrideVisible={options.bodyOverrideVisible ?? false}
            emptyStateText="暂无会话消息"
            showWorkbenchBackground={options.showWorkbenchBackground ?? false}
            onRestoreConversation={options.onRestoreConversation}
            translate={createCollaborationTranslator('zh-CN')}
            composer={options.composer === false ? null : <textarea defaultValue="保留草稿" />}
          >
            <div data-testid="message-area">消息区域</div>
          </TemporaryConversationLayout>
        )
      )
    }

    renderExpanded({ expanded: false, count: 0 })
    const input = view.container.querySelector('textarea')!
    input.value = '继续输入'
    const shell = () =>
      view.container.querySelector('[data-testid="right-workspace-chat-composer-shell"]')!
    expect(shell().className).not.toContain('-mt-6')

    renderExpanded({ expanded: true, count: 0 })
    expect(view.container.querySelector('textarea')).toBe(input)
    expect(input.value).toBe('继续输入')
    expect(shell().className).not.toContain('-mt-6')

    renderExpanded({ count: 2 })
    expect(view.container.querySelector('textarea')).toBe(input)
    expect(input.value).toBe('继续输入')
    expect(shell().className).toContain('-mt-6')
    expect(shell().className).toContain('z-10')
    expect(shell().querySelector('.bg-gradient-to-t')).not.toBeNull()

    renderExpanded({ count: 2, bodyOverrideVisible: true })
    expect(view.container.querySelector('textarea')).toBe(input)
    expect(shell().className).not.toContain('-mt-6')
    expect(shell().querySelector('.bg-gradient-to-t')).toBeNull()

    renderExpanded({ count: 2, showWorkbenchBackground: true })
    expect(view.container.querySelector('textarea')).toBe(input)
    expect(shell().className).toContain('bg-transparent')
    expect(shell().className).toContain('-mt-6')
    expect(shell().querySelector('.bg-gradient-to-t')).toBeNull()

    renderExpanded({ count: 2, composer: false, onRestoreConversation: () => {} })
    expect(shell().className).toContain('-mt-6')
    expect(shell().className).toContain('pt-6')
    expect(
      view.container.querySelector('[data-testid="restore-conversation-from-expanded-workspace-button"]')
    ).not.toBeNull()

    renderExpanded({ count: 2, composer: false })
    expect(shell().className).not.toContain('-mt-6')
    expect(shell().className).not.toContain('pt-6')
  })
})
