import { BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
import { readNativeDialogCopy } from './native-dialog-copy.js'

interface FeedbackReview {
  title: string
  description: string
  host: string
  projectId: string
  bundle: boolean
}

export async function confirmFeedback(
  parent: BrowserWindow,
  review: FeedbackReview,
  language?: string
): Promise<boolean> {
  const copy = await readNativeDialogCopy(language)
  if (parent.isDestroyed()) return false
  const bounds = parent.getContentBounds()
  const window = new BrowserWindow({
    parent,
    modal: true,
    show: false,
    frame: false,
    resizable: false,
    fullscreenable: false,
    width: Math.min(520, Math.floor(bounds.width * 0.92)),
    height: Math.min(480, Math.floor(bounds.height * 0.85)),
    title: copy.feedback_submit_native_confirmation,
    webPreferences: {
      preload: fileURLToPath(new URL('../feedback-confirmation-preload.cjs', import.meta.url)),
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
    },
  })
  const contents = window.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => finish(false), 110_000)
    window.once('closed', () => clearTimeout(timer))
    const finish = (accepted: boolean) => {
      resolve(accepted)
      if (!window.isDestroyed()) window.destroy()
    }
    window.once('closed', () => resolve(false))
    contents.once('render-process-gone', () => finish(false))
    contents.ipc.once('feedback:decision', (event, accepted) => {
      finish(event.senderFrame === contents.mainFrame && accepted === true)
    })
    contents.ipc.once('feedback:ready', (_event, height) => {
      if (window.isDestroyed()) return
      // macOS adjusts sheet bounds when attaching to the parent.
      window.show()
      if (!window.isDestroyed())
        window.setContentSize(
          window.getContentSize()[0],
          Math.min(height, Math.floor(bounds.height * 0.85))
        )
    })
    void window
      .loadFile(fileURLToPath(new URL('../feedback-confirmation.html', import.meta.url)))
      .then(() => {
        if (window.isDestroyed()) return
        contents.send('feedback:review', {
          heading: copy.feedback_submit_native_confirmation,
          title: review.title,
          description: review.description,
          destination: copy.feedback_submit_native_destination,
          recipient:
            review.host +
            ' · ' +
            copy.feedback_submit_native_project.replace('{{id}}', review.projectId),
          attachment: copy.feedback_submit_native_attachment,
          notice: review.bundle
            ? copy.feedback_submit_native_bundle_notice
            : copy.feedback_submit_native_text_notice,
          cancel: copy.cancel,
          submit: copy.feedback_submit,
          close: copy.close_dialog,
        })
      })
      .catch(error => {
        reject(error)
        if (!window.isDestroyed()) window.destroy()
      })
  })
}
