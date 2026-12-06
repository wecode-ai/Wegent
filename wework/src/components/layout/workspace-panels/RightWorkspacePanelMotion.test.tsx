import { act, render, screen } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { RightWorkspacePanelMotion } from './RightWorkspacePanelMotion'

const originalGetAnimations = Element.prototype.getAnimations

afterEach(() => {
  if (originalGetAnimations) Element.prototype.getAnimations = originalGetAnimations
  else Reflect.deleteProperty(Element.prototype, 'getAnimations')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

class ControlledTransition {
  transitionProperty = 'width'
  effect = null
  playState: AnimationPlayState = 'running'
  private complete!: () => void
  finished = new Promise<void>(resolve => {
    this.complete = resolve
  })

  finish() {
    this.playState = 'finished'
    this.complete()
  }
}

function Panel({
  open,
  transitionDisabled = false,
  twoPhaseReveal = false,
  closedFlowWidth = '0px',
}: {
  open: boolean
  transitionDisabled?: boolean
  twoPhaseReveal?: boolean
  closedFlowWidth?: string
}) {
  const [motion, setMotion] = useState(() => ({
    open,
    retained: open,
    slideOpen: open,
    settled: true,
  }))
  if (motion.open !== open) {
    if (open) {
      setMotion({
        open: true,
        retained: true,
        slideOpen: !twoPhaseReveal || motion.retained || transitionDisabled,
        settled: transitionDisabled,
      })
    } else {
      setMotion({
        open: false,
        retained: transitionDisabled ? false : motion.retained,
        slideOpen: false,
        settled: transitionDisabled || !motion.retained,
      })
    }
  }
  const finishReveal = useCallback(
    () =>
      setMotion(current =>
        current.open && !current.slideOpen ? { ...current, slideOpen: true } : current
      ),
    []
  )
  const finishEnter = useCallback(
    () =>
      setMotion(current =>
        current.open && current.slideOpen && !current.settled
          ? { ...current, settled: true }
          : current
      ),
    []
  )
  const finishExit = useCallback(
    () =>
      setMotion(current =>
        !current.open && (current.retained || !current.settled)
          ? { ...current, retained: false, settled: true }
          : current
      ),
    []
  )
  return (
    <div>
      <div data-testid="desktop-workbench-scroll-frame" />
      <RightWorkspacePanelMotion
        open={open}
        slideOpen={open && (motion.slideOpen || transitionDisabled)}
        present={open || motion.retained}
        settled={transitionDisabled || motion.settled}
        expanded={false}
        width="400px"
        closedFlowWidth={closedFlowWidth}
        transitionDisabled={transitionDisabled}
        showWorkbenchBackground={false}
        onRevealReady={finishReveal}
        onEnterComplete={finishEnter}
        onExitComplete={finishExit}
      >
        <div>Retained panel</div>
      </RightWorkspacePanelMotion>
    </div>
  )
}

test('retains the panel through exit and ignores a completed exit after reopening', async () => {
  vi.stubGlobal('CSSTransition', ControlledTransition)
  let transition: ControlledTransition | null = null
  Element.prototype.getAnimations = () => (transition ? [transition as unknown as Animation] : [])
  const { rerender } = render(<Panel open />)
  const shell = screen.getByTestId('right-workspace-panel-shell')
  const firstExit = new ControlledTransition()
  transition = firstExit
  rerender(<Panel open={false} />)
  expect(shell.dataset.panelPresent).toBe('true')
  expect(shell).toHaveAttribute('aria-hidden', 'true')

  transition = null
  rerender(<Panel open />)
  await act(async () => firstExit.finish())
  expect(shell.dataset.panelPresent).toBe('true')
  expect(shell).toHaveAttribute('aria-hidden', 'false')

  const secondExit = new ControlledTransition()
  transition = secondExit
  rerender(<Panel open={false} />)
  expect(shell.dataset.panelPresent).toBe('true')
  await act(async () => secondExit.finish())
  expect(shell.dataset.panelPresent).toBe('false')

  transition = null
  rerender(<Panel open transitionDisabled />)
  rerender(<Panel open={false} transitionDisabled />)
  expect(shell.dataset.panelPresent).toBe('false')
})

test('prepares a closed panel offscreen for two animation frames, preserves closedFlowWidth, and aborts cleanly if closed early', async () => {
  vi.stubGlobal('CSSTransition', ControlledTransition)
  const frames: FrameRequestCallback[] = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.push(callback)
    return frames.length
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  let transition: ControlledTransition | null = null
  Element.prototype.getAnimations = () => (transition ? [transition as unknown as Animation] : [])

  const { rerender } = render(<Panel open={false} twoPhaseReveal closedFlowWidth="320px" />)
  const shell = screen.getByTestId('right-workspace-panel-shell')
  const motion = screen.getByTestId('right-workspace-panel-motion')
  const spacer = screen.getByTestId('right-workspace-panel-spacer')
  expect(spacer.style.width).toBe('0px')

  rerender(<Panel open twoPhaseReveal closedFlowWidth="320px" />)
  expect(shell.dataset.panelPresent).toBe('true')
  expect(shell).toHaveAttribute('aria-hidden', 'true')
  expect(shell.style.width).toBe('0px')
  expect(motion.style.width).toBe('400px')
  expect(spacer.style.width).toBe('320px')
  expect(spacer.className).toContain('transition-none')

  act(() => {
    frames.shift()?.(16)
  })
  expect(shell.style.width).toBe('0px')
  expect(shell).toHaveAttribute('aria-hidden', 'true')

  const enterTransition = new ControlledTransition()
  transition = enterTransition
  act(() => {
    frames.shift()?.(32)
  })
  expect(shell).toHaveAttribute('aria-hidden', 'false')
  expect(shell.style.width).toBe('400px')
  expect(shell.className).toContain('transition-[width]')
  expect(motion.style.width).toBe('400px')
  expect(spacer.style.width).toBe('0px')
  expect(spacer.className).toContain('transition-[width]')

  await act(async () => enterTransition.finish())
  expect(shell.className).toContain('transition-none')
  expect(motion.style.width).toBe('100%')
  expect(spacer.className).toContain('transition-none')

  const exitTransition = new ControlledTransition()
  transition = exitTransition
  rerender(<Panel open={false} twoPhaseReveal closedFlowWidth="320px" />)
  expect(shell.style.width).toBe('0px')
  expect(shell.className).toContain('transition-[width]')
  expect(motion.style.width).toBe('400px')
  expect(spacer.style.width).toBe('320px')
  expect(spacer.className).toContain('transition-[width]')
  await act(async () => exitTransition.finish())
  expect(shell.dataset.panelPresent).toBe('false')
  expect(spacer.style.width).toBe('0px')
  expect(spacer.className).toContain('transition-none')

  // Closing immediately during the prepare phase must hide cleanly without waiting for rAF.
  transition = null
  frames.length = 0
  rerender(<Panel open twoPhaseReveal closedFlowWidth="320px" />)
  expect(shell.style.width).toBe('0px')
  expect(spacer.style.width).toBe('320px')
  rerender(<Panel open={false} twoPhaseReveal closedFlowWidth="320px" />)
  expect(shell.dataset.panelPresent).toBe('false')
  expect(spacer.style.width).toBe('0px')
})

test('settles stalled transitions via fallback timer when compositor frames are frozen', async () => {
  vi.useFakeTimers()
  try {
    vi.stubGlobal('CSSTransition', ControlledTransition)
    let transition: ControlledTransition | null = null
    Element.prototype.getAnimations = () => (transition ? [transition as unknown as Animation] : [])

    const { rerender } = render(<Panel open={false} />)
    const shell = screen.getByTestId('right-workspace-panel-shell')

    // Simulate an occluded window where enter transition stays running indefinitely.
    const stalledEnter = new ControlledTransition()
    transition = stalledEnter
    rerender(<Panel open />)
    expect(shell.dataset.panelSettled).toBe('false')
    expect(shell.style.willChange).toBe('width')

    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(shell.dataset.panelSettled).toBe('true')
    expect(shell.style.willChange).toBe('')

    // Simulate an occluded window where exit transition stays running indefinitely.
    const stalledExit = new ControlledTransition()
    transition = stalledExit
    rerender(<Panel open={false} />)
    expect(shell.dataset.panelPresent).toBe('true')
    expect(shell.style.willChange).toBe('width')

    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(shell.dataset.panelPresent).toBe('false')
    expect(shell.dataset.panelSettled).toBe('true')
    expect(shell.style.willChange).toBe('')
  } finally {
    vi.useRealTimers()
  }
})
