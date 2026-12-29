// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button } from '../markdown/Button'
import { DialogSurface } from './DialogSurface'
import { Tooltip, shouldOpenConditionalTooltip } from './Tooltip'

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

function render(node: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root!.render(node)
  })
  return container
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  container?.remove()
  container = null
  vi.useRealTimers()
})

describe('Tooltip and Button conditional tooltip rules', () => {
  it('lets Escape reach the focused dialog field when another control is hovered', async () => {
    vi.useFakeTimers()
    const close = vi.fn()
    const host = render(
      <DialogSurface onClose={close} render={<div />}>
        <input aria-label="Project name" />
        <Tooltip label="/home/project/workspace" onlyWhenTruncated="not-full">
          <button>workspace</button>
        </Tooltip>
      </DialogSurface>
    )
    await act(async () => vi.runAllTicks())
    const trigger = host.querySelector('button')!
    const input = host.querySelector('input')!
    const escape = async (target: HTMLElement) => {
      await act(async () => {
        target.focus()
        trigger.dispatchEvent(
          new PointerEvent('pointerover', {
            bubbles: true,
            pointerType: 'mouse',
          })
        )
        await vi.advanceTimersByTimeAsync(750)
      })
      expect(document.activeElement).toBe(target)
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull()
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          })
        )
      })
      expect(document.querySelector('[role="tooltip"]')).toBeNull()
    }
    await escape(trigger)
    expect(close).not.toHaveBeenCalled()
    await escape(input)
    expect(close).toHaveBeenCalledOnce()
  })

  it('suppresses native title on Button and shows rounded Tooltip for icon-only buttons', async () => {
    vi.useFakeTimers()
    const host = render(
      <Button variant="unstyled" aria-label="最小化" title="最小化">
        <svg aria-hidden="true" />
      </Button>
    )
    const button = host.querySelector('button')!
    expect(button.getAttribute('title')).toBeNull()
    expect(button.getAttribute('data-tooltip-label')).toBe('最小化')

    act(() => {
      button.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        })
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    const tooltip = document.body.querySelector('[role="tooltip"]')
    expect(tooltip).not.toBeNull()
    expect(tooltip?.textContent).toBe('最小化')
  })

  it('does not open Tooltip for untruncated labeled buttons, but opens when text is clipped', async () => {
    vi.useFakeTimers()
    const host = render(
      <Button variant="unstyled" aria-label="请选择项目">
        <span className="truncate" style={{ overflowX: 'hidden' }}>
          请选择项目
        </span>
      </Button>
    )
    const button = host.querySelector('button')!
    const textSpan = button.querySelector('span')!
    expect(shouldOpenConditionalTooltip(button, true, '请选择项目')).toBe(false)

    act(() => {
      button.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        })
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()

    Object.defineProperty(textSpan, 'clientWidth', {
      value: 60,
      configurable: true,
    })
    Object.defineProperty(textSpan, 'scrollWidth', {
      value: 140,
      configurable: true,
    })
    expect(shouldOpenConditionalTooltip(button, true, '请选择项目')).toBe(true)

    act(() => {
      button.dispatchEvent(
        new PointerEvent('pointerout', {
          bubbles: true,
          pointerType: 'mouse',
        })
      )
      button.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        })
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('请选择项目')
  })

  it('opens in not-full mode when displayed text is abbreviated, and stays closed when full text fits', () => {
    const host = render(
      <>
        <Tooltip label="/Users/alice/projects/wegent" onlyWhenTruncated="not-full">
          <span data-testid="short">~/projects/wegent</span>
        </Tooltip>
        <Tooltip label="完整标题" onlyWhenTruncated="not-full">
          <span data-testid="full">完整标题</span>
        </Tooltip>
      </>
    )
    const shortEl = host.querySelector<HTMLElement>('[data-testid="short"]')!
    const fullEl = host.querySelector<HTMLElement>('[data-testid="full"]')!
    expect(shouldOpenConditionalTooltip(shortEl, 'not-full', '/Users/alice/projects/wegent')).toBe(
      true
    )
    expect(shouldOpenConditionalTooltip(fullEl, 'not-full', '完整标题')).toBe(false)
    // Closed tooltips must not pollute parent textContent.
    expect(fullEl.parentElement?.textContent).toBe('~/projects/wegent完整标题')
  })

  it('ignores unrelated pointerout/pointerover on non-tooltip elements while pending or open', async () => {
    vi.useFakeTimers()
    const host = render(
      <div>
        <Tooltip label="README file.md" testId="assistant-markdown-link-tooltip">
          <button type="button" data-testid="link">
            README file.md
          </button>
        </Tooltip>
        <div data-testid="unrelated-a">A</div>
        <div data-testid="unrelated-b">B</div>
      </div>
    )
    const link = host.querySelector<HTMLElement>('[data-testid="link"]')!
    const unrelatedA = host.querySelector<HTMLElement>('[data-testid="unrelated-a"]')!
    const unrelatedB = host.querySelector<HTMLElement>('[data-testid="unrelated-b"]')!

    act(() => {
      link.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      unrelatedA.dispatchEvent(
        new PointerEvent('pointerout', {
          bubbles: true,
          pointerType: 'mouse',
          relatedTarget: unrelatedB,
        })
      )
      unrelatedB.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    expect(
      document.body.querySelector('[data-testid="assistant-markdown-link-tooltip"]')
    ).not.toBeNull()

    act(() => {
      link.dispatchEvent(
        new PointerEvent('pointerout', {
          bubbles: true,
          pointerType: 'mouse',
          relatedTarget: unrelatedB,
        })
      )
    })
    expect(
      document.body.querySelector('[data-testid="assistant-markdown-link-tooltip"]')
    ).toBeNull()
  })

  it('auto-dismisses an open conditional tooltip when its text updates to become fully visible', async () => {
    vi.useFakeTimers()
    const renderView = (visible: string, full: string) => (
      <Tooltip label={full} onlyWhenTruncated="not-full" testId="dynamic-tooltip">
        <span data-testid="dynamic-trigger">{visible}</span>
      </Tooltip>
    )
    const host = render(renderView('index.ts', '/workspace/src/a/index.ts'))
    const trigger = host.querySelector<HTMLElement>('[data-testid="dynamic-trigger"]')!

    act(() => {
      trigger.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750)
    })
    expect(document.body.querySelector('[data-testid="dynamic-tooltip"]')?.textContent).toBe(
      '/workspace/src/a/index.ts'
    )

    // Updating the visible text so it already contains the full label must close the open tooltip.
    await act(async () => {
      root!.render(renderView('路径: /workspace/src/a/index.ts', '/workspace/src/a/index.ts'))
    })
    expect(document.body.querySelector('[data-testid="dynamic-tooltip"]')).toBeNull()
  })
})
