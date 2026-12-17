import { TooltipContent, Tooltip as UiTooltip } from '@ui-sdk/react/tooltip'
import {
  cloneElement,
  isValidElement,
  useCallback,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { useWindowEvent } from '../dom-events'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { useCollaborationPortalTheme } from '../theme'
import { KeyboardShortcut } from './KeyboardShortcut'
import { TooltipContext } from './tooltipContext'

const SHOW_DELAY_MS = 700
const WARM_HANDOFF_MS = 300
const KEYBOARD_FOCUS_WINDOW_MS = 100

let lastTooltipClosedAt = 0
let activeDismiss: (() => void) | null = null
let lastKeyboardNavigationAt = 0
let modalityTracked = false

function ensureKeyboardModalityTracking(): void {
  if (modalityTracked || typeof window === 'undefined') return
  modalityTracked = true
  window.addEventListener(
    'keydown',
    event => {
      if (
        event.key === 'Tab' ||
        event.key.startsWith('Arrow') ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        lastKeyboardNavigationAt = Date.now()
      } else if (
        event.key !== 'Shift' &&
        event.key !== 'Control' &&
        event.key !== 'Alt' &&
        event.key !== 'Meta'
      ) {
        lastKeyboardNavigationAt = 0
      }
    },
    { capture: true }
  )
  window.addEventListener(
    'pointerdown',
    () => {
      lastKeyboardNavigationAt = 0
    },
    { capture: true }
  )
}

export interface TooltipProps {
  label: string
  disabled?: boolean
  shortcut?: string
  side?: 'top' | 'bottom'
  align?: 'start' | 'center' | 'end'
  testId?: string
  className?: string
  /**
   * - `true`: open only when the trigger is icon/symbol-only or visually clipped/truncated.
   * - `'not-full'`: also open when the visible text does not equal the full `label`
   *   (e.g. abbreviated paths, relative timestamps, JS-truncated strings, extra context).
   */
  onlyWhenTruncated?: boolean | 'not-full'
  children: ReactNode
}

type TriggerProps = {
  ref?: Ref<HTMLElement>
  title?: string
  'data-tooltip-trigger'?: string
  'data-tooltip-label'?: string
  'aria-describedby'?: string
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void
  onFocus?: (event: FocusEvent<HTMLElement>) => void
  onBlur?: (event: FocusEvent<HTMLElement>) => void
}

function isHiddenOrDecorative(element: Element): boolean {
  return (
    element.getAttribute('aria-hidden') === 'true' ||
    element.hasAttribute('hidden') ||
    element.classList.contains('sr-only')
  )
}

function visibleTextOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof HTMLElement)) return ''
  if (isHiddenOrDecorative(node) || !node.textContent?.trim()) return ''
  const style = window.getComputedStyle(node)
  if (style.display === 'none' || style.visibility === 'hidden') return ''
  let text = ''
  for (let child = node.firstChild; child; child = child.nextSibling) {
    text += visibleTextOf(child)
  }
  return text
}

function isClipped(element: HTMLElement): boolean {
  const horizontalClip = element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1
  const verticalClip = element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1
  if (!horizontalClip && !verticalClip) return false
  const style = window.getComputedStyle(element)
  if (horizontalClip && style.overflowX !== 'visible') return true
  if (verticalClip && style.overflowY !== 'visible') return true
  return false
}

function isElementOrDescendantClipped(element: HTMLElement): boolean {
  if (!element.textContent?.trim()) return false
  if (isClipped(element)) return true
  for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
    if (!(child instanceof HTMLElement) || isHiddenOrDecorative(child)) continue
    if (isElementOrDescendantClipped(child)) return true
  }
  return false
}

function normalizeTooltipText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function shouldOpenConditionalTooltip(
  trigger: HTMLElement | null,
  mode: true | 'not-full' = true,
  label = ''
): boolean {
  if (!trigger) return true
  const visibleText = normalizeTooltipText(visibleTextOf(trigger))
  if (!/[\p{L}\p{N}]/u.test(visibleText)) return true
  if (mode === 'not-full') {
    const normalizedLabel = normalizeTooltipText(label)
    if (normalizedLabel && visibleText !== normalizedLabel) return true
  }
  return isElementOrDescendantClipped(trigger)
}

function setRefValue<T>(ref: Ref<T> | undefined, value: T | null): (() => void) | void {
  if (!ref) return
  if (typeof ref === 'function') {
    const cleanup = ref(value)
    return typeof cleanup === 'function' ? cleanup : undefined
  }
  ;(ref as { current: T | null }).current = value
}

function ActiveTooltipOverlay({
  id,
  anchor,
  label,
  shortcut,
  side,
  align,
  testId,
  className,
  onDismiss,
}: {
  id: string
  anchor: HTMLElement
  label: string
  shortcut?: string
  side: 'top' | 'bottom'
  align: 'start' | 'center' | 'end'
  testId?: string
  className?: string
  onDismiss: () => void
}) {
  const theme = useCollaborationPortalTheme()
  useWindowEvent('resize', onDismiss)
  useWindowEvent('scroll', onDismiss, { capture: true })
  useWindowEvent('pointerdown', onDismiss, { capture: true })
  useWindowEvent(
    'keydown',
    event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onDismiss()
    },
    { capture: true }
  )

  const portalContainer = typeof document !== 'undefined' ? document.body : undefined

  return (
    <UiTooltip open>
      <TooltipContent
        {...theme}
        id={id}
        anchor={anchor}
        container={portalContainer}
        data-testid={testId}
        side={side}
        align={align}
        sideOffset={8}
        collisionPadding={8}
        className={cn(
          theme.className,
          'z-system-popover inline-flex max-w-xs items-center gap-2 rounded-lg border border-border bg-popover px-2 py-1 text-sm text-text-primary shadow-lg',
          className
        )}
      >
        <span className="[overflow-wrap:anywhere]">{label}</span>
        {shortcut && <KeyboardShortcut value={shortcut} className="bg-muted" />}
      </TooltipContent>
    </UiTooltip>
  )
}

export function Tooltip({
  label,
  disabled = false,
  shortcut,
  side = 'top',
  align = 'center',
  testId,
  className,
  onlyWhenTruncated = false,
  children,
}: TooltipProps) {
  const tooltipId = useId()
  const triggerRef = useRef<HTMLElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerDownRef = useRef(false)
  const [open, setOpen] = useState(false)
  const effectiveDisabled = disabled || !label.trim()

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const close = useCallback(
    (recordWarmTimestamp = true) => {
      clearTimer()
      setOpen(current => {
        if (current && recordWarmTimestamp) lastTooltipClosedAt = Date.now()
        return false
      })
      if (activeDismiss === closeLatest.current) activeDismiss = null
    },
    [clearTimer]
  )

  if (effectiveDisabled && open) {
    clearTimer()
    setOpen(false)
  }

  const openIfAllowed = useCallback(() => {
    if (effectiveDisabled) return
    const trigger = triggerRef.current
    if (trigger && !trigger.isConnected) return
    if (onlyWhenTruncated && !shouldOpenConditionalTooltip(trigger, onlyWhenTruncated, label)) {
      return
    }
    if (activeDismiss && activeDismiss !== close) activeDismiss()
    activeDismiss = close
    setOpen(true)
  }, [close, effectiveDisabled, label, onlyWhenTruncated])

  const scheduleOpen = useCallback(
    (immediate: boolean) => {
      if (effectiveDisabled) return
      clearTimer()
      if (activeDismiss && activeDismiss !== close) activeDismiss()
      const elapsed = Date.now() - lastTooltipClosedAt
      const warm = elapsed >= 0 && elapsed <= WARM_HANDOFF_MS
      if (immediate || warm) {
        openIfAllowed()
        return
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        openIfAllowed()
      }, SHOW_DELAY_MS)
    },
    [clearTimer, close, effectiveDisabled, openIfAllowed]
  )

  const baseElement: ReactElement<TriggerProps> = isValidElement<TriggerProps>(children) ? (
    children
  ) : (
    <span>{children}</span>
  )
  const childProps = baseElement.props
  const childRef = childProps.ref
  const closeLatest = useRef(close)
  closeLatest.current = close

  const attachTrigger = useCallback(
    (node: HTMLElement | null) => {
      if (node) ensureKeyboardModalityTracking()
      triggerRef.current = node
      const childCleanup = setRefValue(childRef, node)
      return () => {
        if (childCleanup) childCleanup()
        else setRefValue(childRef, null)
        if (!node || !node.isConnected) {
          clearTimer()
          if (activeDismiss === closeLatest.current) activeDismiss = null
          triggerRef.current = null
        }
      }
    },
    [childRef, clearTimer]
  )

  const existingDescribedBy = childProps['aria-describedby']
  const describedBy =
    !effectiveDisabled && open
      ? existingDescribedBy
        ? `${existingDescribedBy} ${tooltipId}`
        : tooltipId
      : existingDescribedBy

  const mergedProps: TriggerProps = effectiveDisabled
    ? {
        ...('title' in childProps && childProps.title !== undefined ? { title: undefined } : {}),
      }
    : {
        ref: attachTrigger,
        title: undefined,
        'data-tooltip-trigger': '',
        'data-tooltip-label': label,
        'aria-describedby': describedBy,
        onPointerEnter: event => {
          childProps.onPointerEnter?.(event)
          if (event.pointerType === 'touch') return
          scheduleOpen(false)
        },
        onPointerLeave: event => {
          childProps.onPointerLeave?.(event)
          close(true)
        },
        onPointerDown: event => {
          childProps.onPointerDown?.(event)
          pointerDownRef.current = true
          close(false)
        },
        onFocus: event => {
          childProps.onFocus?.(event)
          if (pointerDownRef.current) {
            pointerDownRef.current = false
            return
          }
          const elapsed = Date.now() - lastKeyboardNavigationAt
          if (lastKeyboardNavigationAt === 0 || elapsed < 0 || elapsed > KEYBOARD_FOCUS_WINDOW_MS) {
            return
          }
          scheduleOpen(true)
        },
        onBlur: event => {
          childProps.onBlur?.(event)
          pointerDownRef.current = false
          close(false)
        },
      }

  const triggerElement =
    effectiveDisabled && !('title' in childProps && childProps.title !== undefined)
      ? baseElement
      : cloneElement(baseElement, mergedProps)

  return (
    <TooltipContext.Provider value={true}>
      {triggerElement}
      {!effectiveDisabled && open && triggerRef.current ? (
        <ActiveTooltipOverlay
          id={tooltipId}
          anchor={triggerRef.current}
          label={label}
          shortcut={shortcut}
          side={side}
          align={align}
          testId={testId}
          className={className}
          onDismiss={close}
        />
      ) : null}
    </TooltipContext.Provider>
  )
}
