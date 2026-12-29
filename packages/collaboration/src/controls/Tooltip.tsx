import { TooltipContent, Tooltip as UiTooltip } from '@ui-sdk/react/tooltip'
import {
  cloneElement,
  isValidElement,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { KeyboardShortcut } from './KeyboardShortcut'
import { TooltipContext } from './tooltipContext'

const SHOW_DELAY_MS = 700
const WARM_HANDOFF_MS = 300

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
  children?: ReactNode
  'data-tooltip-trigger'?: string
  'data-tooltip-label'?: string
  'data-tooltip-side'?: string
  'data-tooltip-align'?: string
  'data-tooltip-shortcut'?: string
  'data-tooltip-testid'?: string
  'data-tooltip-class'?: string
  'data-tooltip-mode'?: string
}

interface ActiveTooltipState {
  id: string
  anchor: HTMLElement
  label: string
  shortcut?: string
  side: 'top' | 'bottom'
  align: 'start' | 'center' | 'end'
  testId?: string
  className?: string
  theme: {
    className: string
    'data-theme'?: string
    style?: CSSProperties
  }
}

let listenersInstalled = false
let lastTooltipClosedAt = 0
let keyboardFocusPending = false
let nextTooltipSeq = 0
let pendingTrigger: HTMLElement | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let activeTrigger: HTMLElement | null = null
let activeId: string | null = null
let activePrevDescribedBy: string | null = null
let portalHost: HTMLDivElement | null = null
let portalRoot: Root | null = null
let reconcileQueued = false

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
    if (normalizedLabel && !visibleText.includes(normalizedLabel)) return true
  }
  return isElementOrDescendantClipped(trigger)
}

function readThemeFromElement(trigger: HTMLElement): ActiveTooltipState['theme'] {
  const scope = trigger.closest<HTMLElement>('.collaboration-theme')
  if (!scope) return { className: '' }
  const style: Record<string, string> = {}
  for (let index = 0; index < scope.style.length; index++) {
    const property = scope.style[index]
    if (property && property !== 'display') {
      style[property] = scope.style.getPropertyValue(property)
    }
  }
  return {
    className: scope.className,
    ...(scope.dataset.theme ? { 'data-theme': scope.dataset.theme } : {}),
    style: style as CSSProperties,
  }
}

function readStateFromTrigger(trigger: HTMLElement, id: string): ActiveTooltipState | null {
  if (!trigger.isConnected || !trigger.hasAttribute('data-tooltip-trigger')) return null
  const label = trigger.getAttribute('data-tooltip-label')?.trim() ?? ''
  if (!label) return null
  const sideAttr = trigger.getAttribute('data-tooltip-side')
  const alignAttr = trigger.getAttribute('data-tooltip-align')
  return {
    id,
    anchor: trigger,
    label,
    shortcut: trigger.getAttribute('data-tooltip-shortcut') || undefined,
    side: sideAttr === 'bottom' ? 'bottom' : 'top',
    align: alignAttr === 'start' || alignAttr === 'end' ? alignAttr : 'center',
    testId: trigger.getAttribute('data-tooltip-testid') || undefined,
    className: trigger.getAttribute('data-tooltip-class') || undefined,
    theme: readThemeFromElement(trigger),
  }
}

function ActiveTooltipOverlay({ state }: { state: ActiveTooltipState }) {
  const portalContainer = typeof document !== 'undefined' ? document.body : undefined
  return (
    <UiTooltip open>
      <TooltipContent
        {...state.theme}
        id={state.id}
        anchor={state.anchor}
        container={portalContainer}
        data-testid={state.testId}
        side={state.side}
        align={state.align}
        sideOffset={8}
        collisionPadding={8}
        className={cn(
          state.theme.className,
          'z-system-popover inline-flex max-w-xs items-center gap-2 rounded-lg border border-border bg-popover px-2 py-1 text-sm text-text-primary shadow-lg',
          state.className
        )}
      >
        <span className="[overflow-wrap:anywhere]">{state.label}</span>
        {state.shortcut && <KeyboardShortcut value={state.shortcut} className="bg-muted" />}
      </TooltipContent>
    </UiTooltip>
  )
}

function renderActiveOverlay(state: ActiveTooltipState | null): void {
  if (typeof document === 'undefined') return
  if (portalHost && !portalHost.isConnected) {
    portalRoot?.unmount()
    portalRoot = null
    portalHost = null
  }
  if (!state) {
    if (portalRoot) portalRoot.render(null)
    return
  }
  if (!portalHost) {
    portalHost = document.createElement('div')
    portalHost.setAttribute('data-wegent-tooltip-host', '')
    document.body.appendChild(portalHost)
    portalRoot = createRoot(portalHost)
  }
  portalRoot?.render(<ActiveTooltipOverlay state={state} />)
}

function clearPendingTimer(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
  pendingTrigger = null
}

function restoreDescribedBy(): void {
  if (!activeTrigger) return
  if (activePrevDescribedBy === null) {
    activeTrigger.removeAttribute('aria-describedby')
  } else {
    activeTrigger.setAttribute('aria-describedby', activePrevDescribedBy)
  }
}

function closeActiveTooltip(recordWarmTimestamp: boolean): void {
  if (!activeTrigger) return
  restoreDescribedBy()
  activeTrigger = null
  activeId = null
  activePrevDescribedBy = null
  if (recordWarmTimestamp) lastTooltipClosedAt = Date.now()
  renderActiveOverlay(null)
}

function openTooltipFor(trigger: HTMLElement): void {
  if (!trigger.isConnected || !trigger.hasAttribute('data-tooltip-trigger')) return
  const label = trigger.getAttribute('data-tooltip-label')?.trim() ?? ''
  if (!label) return
  const mode = trigger.getAttribute('data-tooltip-mode')
  if (
    (mode === 'truncated' || mode === 'not-full') &&
    !shouldOpenConditionalTooltip(trigger, mode === 'not-full' ? 'not-full' : true, label)
  ) {
    return
  }
  if (activeTrigger && activeTrigger !== trigger) closeActiveTooltip(true)
  const id = activeTrigger === trigger && activeId ? activeId : `wegent-tooltip-${++nextTooltipSeq}`
  const state = readStateFromTrigger(trigger, id)
  if (!state) return
  if (activeTrigger !== trigger) {
    activeTrigger = trigger
    activeId = id
    activePrevDescribedBy = trigger.getAttribute('aria-describedby')
    trigger.setAttribute(
      'aria-describedby',
      activePrevDescribedBy ? `${activePrevDescribedBy} ${id}` : id
    )
  }
  renderActiveOverlay(state)
}

function scheduleOpenFor(trigger: HTMLElement): void {
  clearPendingTimer()
  const elapsed = Date.now() - lastTooltipClosedAt
  if (elapsed >= 0 && elapsed <= WARM_HANDOFF_MS) {
    openTooltipFor(trigger)
    return
  }
  pendingTrigger = trigger
  pendingTimer = setTimeout(() => {
    const target = pendingTrigger
    pendingTimer = null
    pendingTrigger = null
    if (target) openTooltipFor(target)
  }, SHOW_DELAY_MS)
}

function reconcileActiveTooltip(): void {
  reconcileQueued = false
  if (!activeTrigger || !activeId) return
  const next = readStateFromTrigger(activeTrigger, activeId)
  if (!next) {
    closeActiveTooltip(false)
    return
  }
  const mode = activeTrigger.getAttribute('data-tooltip-mode')
  if (
    (mode === 'truncated' || mode === 'not-full') &&
    !shouldOpenConditionalTooltip(
      activeTrigger,
      mode === 'not-full' ? 'not-full' : true,
      next.label
    )
  ) {
    closeActiveTooltip(false)
    return
  }
  renderActiveOverlay(next)
}

function queueActiveReconcile(): void {
  if (!activeTrigger || reconcileQueued) return
  reconcileQueued = true
  queueMicrotask(reconcileActiveTooltip)
}

function detachIfActive(node: HTMLElement | null): (() => void) | undefined {
  if (!node) return undefined
  return () => {
    if (activeTrigger === node) closeActiveTooltip(false)
    if (pendingTrigger === node) clearPendingTimer()
  }
}

function setRefValue<T>(ref: Ref<T>, value: T | null): (() => void) | void {
  if (typeof ref === 'function') {
    const cleanup = ref(value)
    return typeof cleanup === 'function' ? cleanup : undefined
  }
  ;(ref as { current: T | null }).current = value
}

const composedRefCache = new WeakMap<object, Ref<HTMLElement>>()

function composeDetachRef(childRef: Ref<HTMLElement>): Ref<HTMLElement> {
  if (typeof childRef !== 'function' && typeof childRef !== 'object') return detachIfActive
  const key = childRef as object
  const cached = composedRefCache.get(key)
  if (cached) return cached
  const composed: Ref<HTMLElement> = (node: HTMLElement | null) => {
    const childCleanup = setRefValue(childRef, node)
    return () => {
      if (childCleanup) childCleanup()
      else setRefValue(childRef, null)
      if (!node || !node.isConnected) {
        if (activeTrigger === node) closeActiveTooltip(false)
        if (pendingTrigger === node) clearPendingTimer()
      } else if (activeTrigger === node) {
        queueActiveReconcile()
      }
    }
  }
  composedRefCache.set(key, composed)
  return composed
}

function closestTooltipTrigger(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) {
    return target.closest<HTMLElement>('[data-tooltip-trigger]')
  }
  if (target instanceof Element) {
    return target.closest<HTMLElement>('[data-tooltip-trigger]')
  }
  return null
}

function ensureDelegatedTooltipListeners(): void {
  if (listenersInstalled || typeof document === 'undefined' || typeof window === 'undefined') return
  listenersInstalled = true

  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return
    const trigger = closestTooltipTrigger(event.target)
    if (!trigger) return
    if (trigger === activeTrigger || trigger === pendingTrigger) return
    if (activeTrigger && activeTrigger !== trigger) closeActiveTooltip(true)
    clearPendingTimer()
    scheduleOpenFor(trigger)
  })

  document.addEventListener('pointerout', event => {
    const target = event.target
    const related = event.relatedTarget
    if (
      pendingTrigger &&
      target instanceof Node &&
      pendingTrigger.contains(target) &&
      !(related instanceof Node && pendingTrigger.contains(related))
    ) {
      clearPendingTimer()
    }
    if (
      activeTrigger &&
      target instanceof Node &&
      activeTrigger.contains(target) &&
      !(related instanceof Node && activeTrigger.contains(related))
    ) {
      closeActiveTooltip(true)
    }
  })

  document.addEventListener(
    'pointerdown',
    () => {
      keyboardFocusPending = false
      clearPendingTimer()
      closeActiveTooltip(false)
    },
    true
  )

  document.addEventListener('focusin', event => {
    if (!keyboardFocusPending) return
    keyboardFocusPending = false
    const trigger = closestTooltipTrigger(event.target)
    if (!trigger || trigger !== event.target) return
    clearPendingTimer()
    openTooltipFor(trigger)
  })

  document.addEventListener('focusout', event => {
    if (pendingTrigger && event.target === pendingTrigger) clearPendingTimer()
    if (activeTrigger && event.target === activeTrigger) closeActiveTooltip(false)
  })

  window.addEventListener(
    'keydown',
    event => {
      if (event.key === 'Escape' && activeTrigger) {
        keyboardFocusPending = false
        // A hover hint must not take Escape from a separately focused control.
        const ownsEscape =
          activeTrigger.isConnected &&
          activeTrigger.hasAttribute('data-tooltip-trigger') &&
          event.composedPath().includes(activeTrigger)
        closeActiveTooltip(false)
        if (ownsEscape) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (
        event.key === 'Tab' ||
        event.key.startsWith('Arrow') ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        keyboardFocusPending = true
      } else if (
        event.key !== 'Shift' &&
        event.key !== 'Control' &&
        event.key !== 'Alt' &&
        event.key !== 'Meta'
      ) {
        keyboardFocusPending = false
      }
    },
    true
  )

  window.addEventListener('scroll', () => closeActiveTooltip(false), {
    capture: true,
    passive: true,
  })
  window.addEventListener('resize', () => closeActiveTooltip(false), { passive: true })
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
  const effectiveDisabled = disabled || !label.trim()
  const baseElement: ReactElement<TriggerProps> = isValidElement<TriggerProps>(children) ? (
    children
  ) : (
    <span>{children}</span>
  )
  const childProps = baseElement.props

  if (activeTrigger) queueActiveReconcile()

  const triggerElement = effectiveDisabled
    ? 'title' in childProps && childProps.title !== undefined
      ? cloneElement(baseElement, { title: undefined })
      : baseElement
    : (ensureDelegatedTooltipListeners(),
      cloneElement(baseElement, {
        ref: childProps.ref ? composeDetachRef(childProps.ref) : detachIfActive,
        title: undefined,
        'data-tooltip-trigger': '',
        'data-tooltip-label': label,
        ...(side !== 'top' ? { 'data-tooltip-side': side } : {}),
        ...(align !== 'center' ? { 'data-tooltip-align': align } : {}),
        ...(shortcut ? { 'data-tooltip-shortcut': shortcut } : {}),
        ...(testId ? { 'data-tooltip-testid': testId } : {}),
        ...(className ? { 'data-tooltip-class': className } : {}),
        ...(onlyWhenTruncated
          ? { 'data-tooltip-mode': onlyWhenTruncated === 'not-full' ? 'not-full' : 'truncated' }
          : {}),
      }))

  const isLeafIntrinsic =
    typeof baseElement.type === 'string' &&
    (childProps.children === null ||
      childProps.children === undefined ||
      typeof childProps.children === 'string' ||
      typeof childProps.children === 'number')

  return isLeafIntrinsic ? (
    triggerElement
  ) : (
    <TooltipContext.Provider value={true}>{triggerElement}</TooltipContext.Provider>
  )
}
