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

  test('surfaces approval prompt when the browser panel is hidden and resolves one-time approval', async () => {
    const user = userEvent.setup()
    render(<BrowserAgentApprovalNotice />)

    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()

    act(() => {
      mocks.emitAgentState(makeApprovalEvent())
    })

    const notice = screen.getByTestId('browser-agent-approval-notice')
    expect(notice).toHaveAttribute('data-notice-kind', 'pending')
    expect(notice).toHaveAttribute('data-approval-id', 'browser-approval-1')
    expect(notice).toHaveTextContent('monitor.example.test/login')
    expect(screen.getByTitle('Password')).toBeInTheDocument()

    await user.click(screen.getByTestId('browser-agent-approval-approve-button'))
    expect(mocks.resolveEmbeddedBrowserAgentApproval).toHaveBeenCalledWith(
      'browser-approval-1',
      true,
      'workspace-browser-task-1'
    )
    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
  })

  test('rejects action on cancel and navigates to browser settings without auto-approving', async () => {
    const user = userEvent.setup()
    render(<BrowserAgentApprovalNotice />)

    act(() => {
      mocks.emitAgentState(makeApprovalEvent())
    })

    await user.click(screen.getByTestId('browser-agent-approval-settings-button'))
    expect(mocks.navigateTo).toHaveBeenCalledWith('/settings/browser')
    expect(mocks.resolveEmbeddedBrowserAgentApproval).not.toHaveBeenCalled()
    expect(screen.getByTestId('browser-agent-approval-notice')).toBeInTheDocument()

    await user.click(screen.getByTestId('browser-agent-approval-reject-button'))
    expect(mocks.resolveEmbeddedBrowserAgentApproval).toHaveBeenCalledWith(
      'browser-approval-1',
      false,
      'workspace-browser-task-1'
    )
    expect(screen.queryByTestId('browser-agent-approval-notice')).not.toBeInTheDocument()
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
})
