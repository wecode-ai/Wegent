import { ipcRenderer } from 'electron'
import type { MacPermissionMode } from './host/computer-use-macos.js'

export interface GuideFrame {
  mode: Exclude<MacPermissionMode, 'unsupported'>
  copy: Record<string, string>
  app: string
  icon: string
  permission: 'accessibility' | 'screenRecording'
  granted: boolean
  edge: 'left' | 'right' | 'none'
}

document.addEventListener('DOMContentLoaded', () => {
  const guide = document.querySelector('main')!
  const close = document.getElementById('close')!
  const done = document.getElementById('done')!
  const app = document.getElementById('app')!
  const copyPath = document.getElementById('copy-path') as HTMLButtonElement
  const icon = document.getElementById('icon') as HTMLImageElement
  const setText = (id: string, value: string) => {
    const element = document.getElementById(id)!
    if (element.textContent !== value) element.textContent = value
  }
  const steps = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-step]'))
  const selectStep = (step: HTMLButtonElement) => {
    for (const item of steps) {
      if (item === step) item.setAttribute('aria-current', 'step')
      else item.removeAttribute('aria-current')
    }
  }
  for (const step of steps) {
    step.onclick = () => {
      selectStep(step)
      setText('hint', '')
    }
  }
  const dismiss = (event: MouseEvent) => {
    if (event.isTrusted) ipcRenderer.send('computer-use-guide:close')
  }
  close.onclick = event => {
    if (event.isTrusted) ipcRenderer.send('computer-use-guide:back')
  }
  done.onclick = dismiss

  let activeFrame: GuideFrame | undefined
  copyPath.onclick = async event => {
    const frame = activeFrame
    if (!event.isTrusted || !frame || copyPath.disabled) return
    selectStep(steps[2])
    copyPath.disabled = true
    const copied = await ipcRenderer.invoke('computer-use-guide:copy-path').catch(() => false)
    copyPath.disabled = false
    if (frame !== activeFrame) return
    const scoped = frame.permission === 'accessibility' && frame.mode === 'app-protection'
    setText(
      'hint',
      copied === true
        ? scoped
          ? frame.copy.computer_use_panel_guide_paste_app
          : frame.copy.computer_use_panel_guide_paste
        : frame.copy.computer_use_panel_guide_copy_failed
    )
  }

  // Cancelling Chromium's drag to initiate a native one can leave a trailing click.
  let dragging = false
  app.onpointerdown = event => {
    if (!event.isTrusted) return
    dragging = false
    selectStep(steps[2])
  }
  app.onclick = event => {
    if (event.isTrusted && (!dragging || event.detail === 0))
      ipcRenderer.send('computer-use-guide:reveal')
  }
  app.ondragstart = event => {
    event.preventDefault()
    if (!event.isTrusted) return
    dragging = true
    ipcRenderer.send('computer-use-guide:drag')
  }

  ipcRenderer.on('computer-use-guide:frame', (_event, frame: GuideFrame) => {
    const { copy, permission, granted, edge, mode } = frame
    guide.dataset.edge = edge
    // Moving Settings can flip the guide while a copy is in flight or its hint is visible.
    if (
      activeFrame?.permission === permission &&
      activeFrame.granted === granted &&
      activeFrame.mode === mode &&
      activeFrame.app === frame.app &&
      activeFrame.copy.computer_use_panel_guide_locale === copy.computer_use_panel_guide_locale
    )
      return
    activeFrame = frame
    const first = permission === 'accessibility'
    const pane = first ? mode.replace('-', '_') : 'screen'
    const title = copy[`computer_use_panel_guide_${pane}`]
    const scoped = first && mode === 'app-protection'
    document.documentElement.lang = copy.computer_use_panel_guide_locale
    document.title = title
    guide.dataset.mode = mode
    guide.dataset.permission = permission
    guide.dataset.granted = String(granted)

    close.title = copy.computer_use_panel_guide_back
    close.setAttribute('aria-label', close.title)
    setText('heading', title)
    steps[0].textContent = scoped
      ? copy.computer_use_panel_guide_recent
      : first
        ? copy.computer_use_panel_guide_add
        : copy.computer_use_panel_guide_add_screen
    steps[1].textContent = copy.computer_use_panel_guide_authenticate
    // Reuse the same two lines for copy feedback so the draggable row stays put.
    const feedback = document.getElementById(granted ? 'feedback' : 'instruction')!
    feedback.prepend(document.getElementById('hint')!)
    setText('label', copy.computer_use_panel_guide_drop)
    app.setAttribute('aria-describedby', granted ? 'granted-note' : 'instruction')
    steps[3].textContent = copy.computer_use_panel_guide_confirm
    steps[4].textContent = copy[`computer_use_panel_guide_${pane}_instruction`]
    selectStep(steps[2])
    setText('granted', copy.computer_use_panel_guide_granted)
    setText(
      'granted-note',
      scoped
        ? copy.computer_use_panel_guide_app_protection_granted
        : copy.computer_use_panel_guide_review
    )
    copyPath.title = copy.computer_use_panel_guide_copy_path
    copyPath.setAttribute('aria-label', copyPath.title)
    setText('hint', '')
    setText('done', copy.computer_use_panel_guide_done)
    setText('reveal', copy.computer_use_panel_guide_reveal)
    setText('name', frame.app)
    app.title = frame.app + ' · ' + copy.computer_use_panel_guide_reveal
    if (icon.getAttribute('src') !== frame.icon) icon.src = frame.icon
  })
})
