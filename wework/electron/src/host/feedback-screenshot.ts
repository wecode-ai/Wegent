import type { BrowserWindow, WebContents } from 'electron'
import { captureWebContentsDataUrl } from './web-contents-capture.js'
import { withTimeout } from './browser-operation-timeout.js'

const overlay = '[data-feedback-screenshot="pending"]'
const inProgress = new WeakSet<BrowserWindow>()

// Wait for the actual opacity transition, then let Chromium paint the clean page.
// With reduced motion there is no transition to await.
function waitForClearPage(contents: WebContents): Promise<boolean> {
  return withTimeout(
    contents.executeJavaScript(`(async () => {
      const dialog = document.querySelector('${overlay}')
      if (!dialog) return false
      const fade = dialog.getAnimations().find(animation => animation.transitionProperty === 'opacity')
      if (fade) await fade.finished
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return dialog.isConnected && dialog.matches('${overlay}') && getComputedStyle(dialog).opacity === '0'
    })()`),
    1500,
    'Feedback fade timed out'
  )
}

export async function captureFeedbackScreenshot(
  window: BrowserWindow | null
): Promise<Buffer | null> {
  if (!window || window.isDestroyed() || !window.isVisible() || inProgress.has(window)) return null
  const contents = window.webContents
  inProgress.add(window)
  try {
    const ready = await withTimeout(
      contents.executeJavaScript(`!!document.querySelector('${overlay}')`),
      1000,
      'Feedback dialog unavailable'
    )
    if (!ready) return null
    const page = await captureWithoutDialog(contents)
    return page ? Buffer.from(page.slice('data:image/png;base64,'.length), 'base64') : null
  } finally {
    inProgress.delete(window)
  }
}

async function captureWithoutDialog(contents: WebContents) {
  const insertion = contents.insertCSS(`${overlay} { opacity: 0 !important; }`)
  try {
    await withTimeout(insertion, 1000, 'Feedback style installation timed out')
    if (!(await waitForClearPage(contents))) return null
    return await captureWebContentsDataUrl(contents, {
      preferDebugger: true,
      attemptTimeoutMs: 1000,
    })
  } finally {
    if (!contents.isDestroyed()) {
      // Even if insertion times out, remove the style when Chromium returns its key.
      const cleanup = insertion.then(key => {
        if (!contents.isDestroyed()) return contents.removeInsertedCSS(key)
      })
      await withTimeout(cleanup, 1000, 'Feedback style cleanup timed out')
    }
  }
}
