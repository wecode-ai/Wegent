import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { EmbeddedBrowserAgentStateEvent } from '@/lib/embedded-browser'

const mocks = vi.hoisted(() => {
  let agentStateHandler: ((event: EmbeddedBrowserAgentStateEvent) => void) | null = null
  return {
    canUseEmbeddedBrowser: vi.fn(() => true),
    getEmbeddedBrowserAgentApprovalStates: vi.fn<() => Promise<EmbeddedBrowserAgentStateEvent[]>>(
      async () => []
    ),
    listenEmbeddedBrowserAgentState: vi.fn(
      (handler: (event: EmbeddedBrowserAgentStateEvent) => void) => {
        agentStateHandler = handler
        return Promise.resolve(() => {
          if (agentStateHandler === handler) agentStateHandler = null
        })
      }
    ),
    resolveEmbeddedBrowserAgentApproval: vi.fn(() => Promise.resolve()),
    navigateTo: vi.fn(),
    emitAgentState(event: EmbeddedBrowserAgentStateEvent) {
      agentStateHandler?.(event)
    },
  }
})

vi.mock('@/lib/embedded-browser', () => ({
  canUseEmbeddedBrowser: mocks.canUseEmbeddedBrowser,
  getEmbeddedBrowserAgentApprovalStates: mocks.getEmbeddedBrowserAgentApprovalStates,
  listenEmbeddedBrowserAgentState: mocks.listenEmbeddedBrowserAgentState,
  resolveEmbeddedBrowserAgentApproval: mocks.resolveEmbeddedBrowserAgentApproval,
}))

vi.mock('@/lib/navigation', () => ({
  navigateTo: mocks.navigateTo,
}))

import { BrowserAgentApprovalNotice } from './BrowserAgentApprovalNotice'
import { browserAgentApprovalSource } from './browserAgentApprovalSource'
import { formatBrowserAgentApprovalReason } from '@/lib/browser-agent-approval'

function makeApprovalEvent(
  overrides: Partial<EmbeddedBrowserAgentStateEvent> = {}
): EmbeddedBrowserAgentStateEvent {
  return {
    label: 'workspace-browser-task-1',
    status: 'needs_user',
    action: 'fill',
    target: null,
    message: 'AI is about to enter sensitive credentials or verification text.',
    errorCode: 'approval_required',
    approval: {
      approvalId: 'browser-approval-1',
      risk: 'high',
      actionKind: 'fill',
      reason: 'AI is about to enter sensitive credentials or verification text.',
      target: { role: 'textbox', name: 'Password' },
      pageUrl: 'https://monitor.example.test/login',
      pageTitle: 'Example Monitor',
      expiresAtUnixMs: Date.now() + 60_000,
    },
    createdAtUnixMs: Date.now(),
    ...overrides,
  }
}

describe('BrowserAgentApprovalNotice', () => {
  beforeEach(() => {
    browserAgentApprovalSource.resetForTests()
    vi.clearAllMocks()
    mocks.canUseEmbeddedBrowser.mockReturnValue(true)
    mocks.getEmbeddedBrowserAgentApprovalStates.mockResolvedValue([])
    mocks.resolveEmbeddedBrowserAgentApproval.mockResolvedValue(undefined)
  })

  afterEach(() => {
    browserAgentApprovalSource.resetForTests()
  })

  test('announces the floating approval as a named nonmodal status', () => {
    render(<BrowserAgentApprovalNotice />)

    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()

    act(() => {
      mocks.emitAgentState(makeApprovalEvent())
    })

    const notice = screen.getByTestId('browser-agent-approval-notice')
    expect(notice).toHaveAttribute('data-notice-kind', 'pending')
    expect(notice).toHaveAttribute('data-approval-id', 'browser-approval-1')
    const title = notice.querySelector('#browser-agent-approval-title')!.textContent!
    expect(screen.getByRole('complementary', { name: title })).toBe(notice)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent(title)
    expect(notice).toHaveTextContent('monitor.example.test/login')
    expect(notice.querySelector('[data-tooltip-label="Password"]')).toBeInTheDocument()
    act(() => mocks.emitAgentState(makeApprovalEvent({ status: 'closed', approval: null })))
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toBeEmptyDOMElement()
  })

  test('suppresses the floating notice while the owning browser panel is visible', () => {
    render(<BrowserAgentApprovalNotice />)

    act(() => {
      browserAgentApprovalSource.registerVisibleBrowserLabel('workspace-browser-task-1')
      mocks.emitAgentState(makeApprovalEvent())
    })
    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()

    act(() => {
      browserAgentApprovalSource.unregisterVisibleBrowserLabel('workspace-browser-task-1')
    })
    expect(screen.getByTestId('browser-agent-approval-notice')).toBeInTheDocument()
  })

  test('restores an existing approval to a newly attached panel', () => {
    render(<BrowserAgentApprovalNotice />)
    const event = makeApprovalEvent()
    const panelState = vi.fn()
    act(() => mocks.emitAgentState(event))
    expect(screen.getByTestId('browser-agent-approval-notice')).toBeInTheDocument()
    const unsubscribe = browserAgentApprovalSource.subscribeAgentState(event.label, panelState)
    try {
      expect(panelState).toHaveBeenLastCalledWith(event)
      act(() => browserAgentApprovalSource.registerVisibleBrowserLabel(event.label))
      expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
      act(() => browserAgentApprovalSource.unregisterVisibleBrowserLabel(event.label))
      expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
        'data-approval-id',
        event.approval!.approvalId
      )
      act(() =>
        mocks.emitAgentState(
          makeApprovalEvent({ status: 'closed', approval: null, errorCode: null })
        )
      )
      expect(panelState).toHaveBeenLastCalledWith(null)
      expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
    } finally {
      unsubscribe()
    }
  })

  test('a late host snapshot cannot resurrect a settled approval', async () => {
    let releaseSnapshot!: (events: EmbeddedBrowserAgentStateEvent[]) => void
    const snapshot = new Promise<EmbeddedBrowserAgentStateEvent[]>(resolve => {
      releaseSnapshot = resolve
    })
    mocks.getEmbeddedBrowserAgentApprovalStates.mockReturnValueOnce(snapshot)
    render(<BrowserAgentApprovalNotice />)
    const event = makeApprovalEvent()
    try {
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        mocks.emitAgentState(event)
        mocks.emitAgentState(makeApprovalEvent({ status: 'idle', approval: null, errorCode: null }))
      })
      await act(async () => {
        releaseSnapshot([event])
        await snapshot
      })
      expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
    } finally {
      releaseSnapshot([])
    }
  })

  test('shows a dismissible expired notice when an unseen approval times out', async () => {
    const user = userEvent.setup()
    render(<BrowserAgentApprovalNotice />)

    act(() => {
      mocks.emitAgentState(makeApprovalEvent())
      mocks.emitAgentState(
        makeApprovalEvent({
          approval: null,
          errorCode: 'approval_expired',
          message: 'Browser action approval was expired.',
          createdAtUnixMs: Date.now() + 100,
        })
      )
    })

    const notice = screen.getByTestId('browser-agent-approval-notice')
    expect(notice).toHaveAttribute('data-notice-kind', 'expired')

    act(() => {
      mocks.emitAgentState(
        makeApprovalEvent({ status: 'running', action: 'waitFor', approval: null, errorCode: null })
      )
      mocks.emitAgentState(
        makeApprovalEvent({ status: 'idle', action: 'inspect', approval: null, errorCode: null })
      )
    })
    expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
      'data-notice-kind',
      'expired'
    )

    await user.click(screen.getByTestId('browser-agent-approval-dismiss-button'))
    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
  })

  test.each(['approved', 'rejected', 'cancelled'] as const)(
    'preserves an expired approval after another request is %s',
    async outcome => {
      const user = userEvent.setup()
      render(<BrowserAgentApprovalNotice />)
      const first = makeApprovalEvent({ target: '#editor' })
      const latest = makeApprovalEvent({
        target: first.target,
        approval: { ...first.approval!, approvalId: 'browser-approval-2' },
        createdAtUnixMs: first.createdAtUnixMs + 1,
      })
      const expired = makeApprovalEvent({
        target: first.target,
        approval: latest.approval,
        errorCode: 'approval_expired',
        message: 'Browser action approval was expired.',
        createdAtUnixMs: latest.createdAtUnixMs + 1,
      })

      act(() => {
        mocks.emitAgentState(first)
        mocks.emitAgentState(latest)
        // The host reports the completed request alongside the remaining approval.
        mocks.emitAgentState(expired)
        mocks.emitAgentState({ ...latest, createdAtUnixMs: expired.createdAtUnixMs + 1 })
      })
      expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
        'data-approval-id',
        latest.approval!.approvalId
      )

      const finish = () => {
        mocks.emitAgentState(makeApprovalEvent({ status: 'idle', approval: null, errorCode: null }))
        if (outcome === 'approved') {
          mocks.emitAgentState(
            makeApprovalEvent({
              status: 'running',
              target: latest.target,
              approval: null,
              errorCode: null,
            })
          )
          mocks.emitAgentState(
            makeApprovalEvent({ status: 'idle', approval: null, errorCode: null })
          )
        } else {
          mocks.emitAgentState(
            makeApprovalEvent({ approval: null, errorCode: `approval_${outcome}` })
          )
        }
      }
      if (outcome === 'cancelled') {
        act(finish)
        expect(mocks.resolveEmbeddedBrowserAgentApproval).not.toHaveBeenCalled()
      } else {
        mocks.resolveEmbeddedBrowserAgentApproval.mockImplementationOnce(async () => finish())
        const approved = outcome === 'approved'
        await user.click(
          screen.getByTestId(
            approved
              ? 'browser-agent-approval-approve-button'
              : 'browser-agent-approval-reject-button'
          )
        )
        expect(mocks.resolveEmbeddedBrowserAgentApproval).toHaveBeenCalledWith(
          latest.approval!.approvalId,
          approved,
          latest.label
        )
      }
      expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
        'data-notice-kind',
        'expired'
      )
      const panelState = vi.fn()
      const unsubscribe = browserAgentApprovalSource.subscribeAgentState(latest.label, panelState)
      try {
        expect(panelState).toHaveBeenLastCalledWith({ ...expired, approval: null })
        act(() => {
          mocks.emitAgentState(
            makeApprovalEvent({
              status: 'running',
              target: '#another-editor',
              approval: null,
              errorCode: null,
              startedOperation: { action: 'fill', target: '#another-editor' },
            })
          )
        })
        expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
          'data-notice-kind',
          'expired'
        )
        act(() => {
          mocks.emitAgentState(
            makeApprovalEvent({
              status: 'running',
              target: expired.target,
              approval: null,
              errorCode: null,
              startedOperation: { action: 'fill', target: expired.target },
            })
          )
        })
        expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
      } finally {
        unsubscribe()
      }
    }
  )

  test('clears a retried timeout even while a different approval is pending', () => {
    render(<BrowserAgentApprovalNotice />)
    const expired = makeApprovalEvent({
      target: '#editor',
      approval: null,
      errorCode: 'approval_expired',
    })
    const pending = makeApprovalEvent({
      action: 'click',
      approval: {
        ...makeApprovalEvent().approval!,
        approvalId: 'other-approval',
        actionKind: 'click',
      },
    })
    act(() => {
      mocks.emitAgentState(pending)
      mocks.emitAgentState({ ...expired, approval: pending.approval })
      // A new action starts while the displayed state still describes the pending approval.
      mocks.emitAgentState({ ...pending, startedOperation: { action: 'fill', target: '#editor' } })
    })
    expect(screen.getByTestId('browser-agent-approval-notice')).toHaveAttribute(
      'data-approval-id',
      'other-approval'
    )
    act(() => {
      mocks.emitAgentState(makeApprovalEvent({ status: 'idle', approval: null, errorCode: null }))
    })
    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
  })

  test('renders submitted callWebTool arguments and dialog prompt text in approval notices', () => {
    const interpolatingT = ((key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key) as unknown as Parameters<
      typeof formatBrowserAgentApprovalReason
    >[0]
    const toolApproval = {
      approvalId: 'tool-approval-1',
      actionKind: 'callWebTool',
      risk: 'high' as const,
      reason: 'Site access',
      target: {
        operation: 'callWebTool',
        permission: 'webTools',
        origin: 'https://shop.example',
        name: 'submit_order',
        arguments: '{"amount":99,"currency":"USD"}',
      },
      pageUrl: 'https://shop.example',
      pageTitle: 'Shop',
      createdAtUnixMs: Date.now(),
      expiresAtUnixMs: Date.now() + 60_000,
    }
    expect(formatBrowserAgentApprovalReason(interpolatingT, toolApproval)).toContain(
      '{\\"amount\\":99,\\"currency\\":\\"USD\\"}'
    )

    render(<BrowserAgentApprovalNotice />)
    act(() => {
      mocks.emitAgentState(makeApprovalEvent({ action: 'callWebTool', approval: toolApproval }))
    })
    expect(screen.getByTestId('browser-agent-approval-notice')).toHaveTextContent(
      'workbench.browser_approval_tool_args'
    )

    const longDialogText = 'Confirm deletion of project archive: ' + 'x'.repeat(300)
    const dialogApproval = {
      approvalId: 'dialog-approval-1',
      actionKind: 'click',
      risk: 'high' as const,
      reason: 'Accept the matching page dialog after clicking? ' + longDialogText,
      target: {
        role: 'button',
        name: 'Delete',
        dialogText: longDialogText,
        promptText: 'DELETE-PROJECT',
      },
      pageUrl: 'https://shop.example/settings',
      pageTitle: 'Settings',
      createdAtUnixMs: Date.now(),
      expiresAtUnixMs: Date.now() + 60_000,
    }
    const dialogReason = formatBrowserAgentApprovalReason(interpolatingT, dialogApproval)
    expect(dialogReason).toContain(longDialogText)
    expect(dialogReason).toContain('DELETE-PROJECT')

    act(() => {
      mocks.emitAgentState(makeApprovalEvent({ action: 'click', approval: dialogApproval }))
    })
    expect(screen.getByTestId('browser-agent-approval-notice')).toHaveTextContent(
      'workbench.browser_approval_dialog_prompt'
    )
  })
})
