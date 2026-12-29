import type { WebContents } from 'electron'
import { browserCommand, cleanupBrowserCommand } from './browser-debugger-command.js'
import { withDebuggerSession } from './debugger-session.js'
import {
  approvalTargetChanged,
  type BrowserNativeClickTargetSnapshot,
  sameNativeClickTarget,
} from './browser-approved-targets.js'

interface Point {
  x: number
  y: number
}
type Button = 'left' | 'right' | 'middle'
type Gesture = 'move' | 'click' | 'doubleClick' | 'drag'
const buttonMask = { left: 1, right: 2, middle: 4 }
const keyMask = new Map([
  ['Alt', 1],
  ['Control', 2],
  ['Meta', 4],
  ['Shift', 8],
])
export interface BrowserPointer {
  kind: Gesture
  points: Point[]
  button: Button
  modifiers: number
}

interface PendingPress extends Point {
  button: Button
  clickCount: number
}
const expectedPress = new WeakMap<WebContents, PendingPress>()

/** Chromium echoes a CDP mousePressed to Electron's before-mouse-event. The
 * one matching press belongs to us only while its dispatch is outstanding. */
export async function dispatchPress(
  page: WebContents,
  expected: PendingPress,
  send: () => Promise<unknown> | void
) {
  if (expectedPress.has(page)) throw new Error('Another pointer press is already in progress.')
  expectedPress.set(page, expected)
  try {
    await send()
  } finally {
    if (expectedPress.get(page) === expected) expectedPress.delete(page)
  }
}

export function consumePress(page: WebContents, mouse: Electron.MouseInputEvent) {
  const expected = expectedPress.get(page)
  if (!expected || mouse.type !== 'mouseDown') return false
  const matches =
    mouse.button === expected.button &&
    mouse.clickCount === expected.clickCount &&
    Math.abs(mouse.x - expected.x) < 1 &&
    Math.abs(mouse.y - expected.y) < 1
  if (matches) expectedPress.delete(page)
  return matches
}

function point(value: unknown): Point {
  const { x, y } = (value ?? {}) as Partial<Point>
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x + y) || x < 0 || y < 0) {
    throw new Error('Each pointer position needs finite positive viewport coordinates.')
  }
  return { x, y }
}

export function pointerInput(input: Record<string, unknown>): BrowserPointer {
  const kind = String(input.kind ?? 'click') as Gesture
  const button = String(input.button ?? 'left') as Button
  if (
    !Object.hasOwn(buttonMask, button) ||
    !['move', 'click', 'doubleClick', 'drag'].includes(kind)
  )
    throw new Error('Invalid pointer action.')
  if (
    kind === 'drag' &&
    (!Array.isArray(input.path) || input.path.length > 256 || input.path.length < 2)
  )
    throw new Error('A drag path needs 2 to 256 points.')
  const points =
    kind === 'drag' && Array.isArray(input.path) ? input.path.map(point) : [point(input)]
  if (kind === 'drag' && points.length === 2) {
    const [start, end] = points
    const steps = Math.min(
      32,
      Math.max(2, Math.ceil(Math.hypot(end.x - start.x, end.y - start.y) / 12))
    )
    const path = Array.from({ length: steps - 1 }, (_, i) => ({
      x: start.x + ((end.x - start.x) * (i + 1)) / steps,
      y: start.y + ((end.y - start.y) * (i + 1)) / steps,
    }))
    points.splice(1, 0, ...path)
  }
  let modifiers = 0
  for (const key of Array.isArray(input.modifiers) ? input.modifiers : []) {
    const bit = keyMask.get(key)
    if (!bit) throw new Error('Invalid pointer modifier.')
    modifiers |= bit
  }
  return { kind, button, points, modifiers }
}

export async function pointerTargets(
  input: BrowserPointer,
  inspect: (point: Point) => Promise<BrowserNativeClickTargetSnapshot>
) {
  const targets = [await inspect(input.points[0])]
  if (input.kind === 'drag') targets.push(await inspect(input.points.at(-1)!))
  return targets
}

export async function dispatchPointer(
  page: WebContents,
  input: BrowserPointer,
  approved: BrowserNativeClickTargetSnapshot[],
  inspect: (pt: Point) => Promise<BrowserNativeClickTargetSnapshot>,
  guard: () => void,
  cursor: (point: Point) => void,
  signal?: AbortSignal,
  deadline?: number
) {
  const { points, button, kind, modifiers } = input
  const start = points[0]
  const end = points.at(-1)!
  const remainingMs = () =>
    deadline === undefined ? undefined : Math.max(1, deadline - performance.now())
  const verify = async () => {
    const actual = await pointerTargets(input, inspect)
    if (
      approved.length !== actual.length ||
      actual.some((t, i) => !sameNativeClickTarget(t, approved[i]))
    ) {
      if (process.env.VITE_WEWORK_E2E === 'true') {
        console.info(
          '[browser-pointer] target changed',
          actual.map((target, index) => ({
            differentFrame: target.frameId !== approved[index]?.frameId,
            differentNode: target.backendNodeId !== approved[index]?.backendNodeId,
            differentRevision: target.metricsRevision !== approved[index]?.metricsRevision,
            differentScale: target.scale !== approved[index]?.scale,
          }))
        )
      }
      throw approvalTargetChanged('The approved pointer target changed.')
    }
    guard()
  }
  return withDebuggerSession(page, async session => {
    const { cssVisualViewport } = await browserCommand(
      session,
      'Page.getLayoutMetrics',
      undefined,
      signal,
      remainingMs()
    )
    if (
      points.some(
        p => p.x >= cssVisualViewport.clientWidth || p.y >= cssVisualViewport.clientHeight
      )
    ) {
      throw new Error('A pointer position is outside the visible viewport.')
    }
    const mouse = (type: string, p: Point, pressed = false, clickCount = 0) => {
      guard()
      return browserCommand(
        session,
        'Input.dispatchMouseEvent',
        {
          type,
          ...p,
          button,
          buttons: pressed ? buttonMask[button] : 0,
          clickCount,
          modifiers,
        },
        signal,
        remainingMs()
      )
    }
    const observe = async () => {
      const { result } = await browserCommand(
        session,
        'Runtime.evaluate',
        {
          expression:
            '[location.href,document.activeElement?.tagName,document.activeElement?.id,document.body?.childElementCount,document.documentElement.scrollHeight,window.__WEWORK_BROWSER_AGENT__?.domRevision]',
          returnByValue: true,
        },
        signal,
        remainingMs()
      )
      return JSON.stringify(result.value)
    }
    await verify()
    const before = await observe()
    cursor(start)
    await mouse('mouseMoved', start)
    let held = false
    let dragData: unknown
    const onDrag = (_: unknown, method: string, params: Record<string, unknown>) => {
      if (method === 'Input.dragIntercepted') dragData = params.data
    }
    const drag = async (type: string, p: Point) => {
      guard()
      await browserCommand(
        session,
        'Input.dispatchDragEvent',
        {
          type,
          ...p,
          modifiers,
          data: dragData,
        },
        signal,
        remainingMs()
      )
    }
    if (kind === 'drag') {
      await browserCommand(
        session,
        'Input.setInterceptDrags',
        { enabled: true },
        signal,
        remainingMs()
      )
      page.debugger.on('message', onDrag)
    }
    try {
      const count = kind === 'doubleClick' ? 2 : kind === 'move' ? 0 : 1
      for (let i = 1; i <= count; i++) {
        await verify()
        held = true
        const scale = approved[0].scale
        await dispatchPress(
          page,
          { x: start.x * scale, y: start.y * scale, button, clickCount: i },
          () => mouse('mousePressed', start, true, i)
        )
        if (kind === 'drag') {
          for (let k = 1; k < points.length; k++) {
            const pt = points[k]
            if (!dragData) await mouse('mouseMoved', pt, true)
          }
          cursor(end)
          if (dragData) {
            await drag('dragEnter', end)
            await drag('dragOver', end)
            await drag('drop', end)
          }
        }
        await mouse('mouseReleased', end, false, i)
        held = false
      }
    } finally {
      if (held && session.isAttached()) {
        await cleanupBrowserCommand(session, 'Input.cancelDragging')
        await cleanupBrowserCommand(session, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: -1,
          y: -1,
          button,
          buttons: 0,
        })
      }
      if (kind === 'drag') {
        page.debugger.off('message', onDrag)
        if (session.isAttached())
          await cleanupBrowserCommand(session, 'Input.setInterceptDrags', { enabled: false })
      }
    }
    const after = await observe().catch(() => null)
    return {
      ok: true,
      kind: 'browser.pointer',
      gesture: kind,
      backend: 'chromium',
      synthetic: false,
      outcome: after && before !== after ? 'effect_observed' : 'dispatched_unverified',
    }
  })
}
