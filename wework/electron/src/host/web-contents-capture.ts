import type { WebContents } from 'electron'
import { HostCapabilityError } from './capability-router.js'
import { withDebuggerSession } from './debugger-session.js'

const CAPTURE_ATTEMPT_TIMEOUT_MS = 10_000

export interface CaptureRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WebContentsCaptureOptions {
  rect?: CaptureRect
  attemptTimeoutMs?: number
  preferDebugger?: boolean
  debuggerFromSurface?: boolean
}

export type WebContentsCaptureTarget = Pick<WebContents, 'capturePage' | 'debugger'>

export async function captureWebContentsDataUrl(
  contents: WebContentsCaptureTarget,
  options: WebContentsCaptureOptions = {}
): Promise<string> {
  const debuggerFromSurface = options.debuggerFromSurface ?? !options.preferDebugger
  const attempts = options.preferDebugger
    ? [
        {
          label: 'CDP Page.captureScreenshot',
          capture: () =>
            captureDebugger(contents, debuggerFromSurface, options.rect, options.attemptTimeoutMs),
        },
        {
          label: 'Electron capturePage',
          capture: () => captureNative(contents, options.rect, options.attemptTimeoutMs),
        },
      ]
    : [
        {
          label: 'Electron capturePage',
          capture: () => captureNative(contents, options.rect, options.attemptTimeoutMs),
        },
        {
          label: 'CDP Page.captureScreenshot',
          capture: () =>
            captureDebugger(contents, debuggerFromSurface, options.rect, options.attemptTimeoutMs),
        },
      ]
  const failures: string[] = []
  for (const attempt of attempts) {
    try {
      return await attempt.capture()
    } catch (error) {
      failures.push(`${attempt.label} failed: ${errorMessage(error)}`)
    }
  }
  throw new HostCapabilityError('e2e_capture_failed', failures.join('; '))
}

/** Document-space clipping avoids scrolling the live page and repeating fixed elements. */
export function captureDocument(contents: WebContentsCaptureTarget, clip?: CaptureRect) {
  return withDebuggerSession(contents, async session => {
    const { cssContentSize } = await session.sendCommand('Page.getLayoutMetrics')
    const rect = clip ?? {
      x: 0,
      y: 0,
      width: Math.ceil(cssContentSize.width),
      height: Math.ceil(cssContentSize.height),
    }
    const { x, y, width, height } = rect
    if (
      ![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      width < 1 ||
      height < 1 ||
      x + width > Math.ceil(cssContentSize.width) ||
      y + height > Math.ceil(cssContentSize.height)
    ) {
      throw new Error('The screenshot region must lie inside the document.')
    }
    if (width * height > 32000000 || width > 32767 || height > 32767)
      throw new Error('The screenshot exceeds the image budget. Choose a smaller region.')
    const { data } = await withCaptureTimeout(
      session.sendCommand('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        fromSurface: true,
        clip: { x, y, width, height, scale: 1 },
      }),
      'Page.captureScreenshot'
    )
    if (typeof data !== 'string' || !data) throw new Error('The screenshot is empty.')
    return { dataUrl: 'data:image/png;base64,' + data, region: rect }
  })
}

async function captureDebugger(
  contents: WebContentsCaptureTarget,
  fromSurface: boolean,
  rect?: CaptureRect,
  timeoutMs?: number
): Promise<string> {
  return withDebuggerSession(contents, async debugSession => {
    const result = (await withCaptureTimeout(
      debugSession.sendCommand('Page.captureScreenshot', {
        captureBeyondViewport: false,
        format: 'png',
        fromSurface,
        ...(rect ? { clip: { ...rect, scale: 1 } } : {}),
      }),
      'CDP Page.captureScreenshot',
      timeoutMs
    )) as { data?: unknown }
    if (typeof result.data === 'string' && result.data.length > 0) {
      return `data:image/png;base64,${result.data}`
    }
    throw new Error('CDP returned an empty screenshot')
  })
}

async function captureNative(
  contents: WebContentsCaptureTarget,
  rect?: CaptureRect,
  timeoutMs?: number
): Promise<string> {
  const image = await withCaptureTimeout(
    contents.capturePage(rect),
    'Electron capturePage',
    timeoutMs
  )
  if (!image.isEmpty()) {
    const dataUrl = image.toDataURL()
    if (dataUrl.length > 'data:image/png;base64,'.length) return dataUrl
  }
  throw new Error('Electron returned an empty screenshot')
}

function withCaptureTimeout<T>(
  promise: Promise<T>,
  operation: string,
  timeoutMs = CAPTURE_ATTEMPT_TIMEOUT_MS
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`${operation} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    promise.then(resolve, reject).finally(() => clearTimeout(timeout))
  })
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return error == null ? 'returned an empty image' : String(error)
}
