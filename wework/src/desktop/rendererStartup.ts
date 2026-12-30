import { invokeDesktopHost } from '@/api/dsh/desktopHost'

// The main window completes startup once, even if several surfaces become ready together.
let completion: Promise<void> | undefined

export function reportRendererReady(source?: string) {
  if (completion) return
  if (source)
    console.info('[startup][renderer]', { step: 'workbench-surface-ready', status: 'completed' })
  completion = invokeDesktopHost<void>('renderer.startupReady', source ? { source } : {})
    .then(() => {
      console.info('[startup][renderer]', {
        step: 'startup-ready-notification',
        status: 'completed',
      })
    })
    .catch(error => {
      completion = undefined
      console.error('[Wework] Failed to reveal the startup window', error)
    })
}
