import type { PanelFrame } from './host/computer-use-panel.js'

const { ipcRenderer } = require('electron') as typeof import('electron')

// Only the private preload sees the IPC channel. App names are always plain text.
ipcRenderer.once('computer-use:labels', (_event, labels: Record<string, string>) => {
  const app = document.getElementById('app')!
  const status = document.getElementById('status')!
  const toggle = document.getElementById('toggle')!
  const takeOver = document.getElementById('take-over')!
  const preview = document.getElementById('preview')!
  const image = document.getElementById('image') as HTMLImageElement
  const unavailable = document.getElementById('unavailable')!
  document.documentElement.lang = labels.language
  document.title = labels.title
  takeOver.textContent = labels.takeOver
  takeOver.title = labels.hint
  unavailable.textContent = labels.unavailable
  image.alt = labels.alt
  image.onload = () => {
    image.hidden = false
    unavailable.hidden = true
  }
  const clear = () => {
    image.hidden = true
    image.removeAttribute('src')
    unavailable.hidden = false
  }
  image.onerror = clear

  let version = 0
  for (const control of [toggle, takeOver]) {
    let pressed: number
    control.onpointerdown = () => {
      pressed = version
    }
    control.onclick = event => {
      if (!event.isTrusted || (control === toggle && event.detail && pressed !== version)) return
      ipcRenderer.send('computer-use:control', version, control.id)
    }
  }
  ipcRenderer.on('computer-use:frame', (_event, frame: PanelFrame) => {
    if (frame.version !== version || frame.app !== app.textContent || !frame.image) clear()
    version = frame.version
    if (app.textContent !== frame.app) app.textContent = app.title = frame.app
    if (status.textContent !== frame.status) status.textContent = status.title = frame.status
    preview.hidden = frame.collapsed
    toggle.title = frame.collapsed ? labels.expand : labels.collapse
    toggle.setAttribute('aria-label', toggle.title)
    toggle.setAttribute('aria-expanded', String(!frame.collapsed))
    if (frame.image && !frame.collapsed) image.src = frame.image
    ipcRenderer.send('computer-use:rendered', version)
  })
})
