import { copy } from './copy.js'
import { styleElement, editorButton } from './editor.js'

type Position = { x: number; y: number }
let position: Position | undefined
let dragging = false
export const toolbarDragging = () => dragging

function clamp(point: Position, element: HTMLElement) {
  const x = Math.max(4, Math.min(innerWidth - element.offsetWidth - 4, point.x))
  const y = Math.max(4, Math.min(innerHeight - element.offsetHeight - 4, point.y))
  element.style.left = x + 'px'
  element.style.top = y + 'px'
  element.style.transform = 'none'
  return { x, y }
}
export function annotationToolbar(hidden: boolean, toggle: () => void, select: () => void) {
  const bar = styleElement(document.createElement('div'), {
    position: 'fixed',
    zIndex: '5',
    top: '10px',
    left: '50%',
    transform: 'translateX(-50%)',
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    padding: '4px 8px',
    borderRadius: '12px',
    background: 'Canvas',
    color: 'CanvasText',
    pointerEvents: 'auto',
    boxShadow: '0 2px 10px rgba(0,0,0,.16)',
    whiteSpace: 'nowrap',
    maxWidth: 'calc(100vw - 8px)',
    boxSizing: 'border-box',
    overflow: 'auto',
    font: '12px system-ui,sans-serif',
  })
  bar.dataset.testid = 'browser-annotation-toolbar'
  const handle = editorButton(copy('move'), 'browser-annotation-move')
  handle.title = copy('move')
  handle.textContent = '⠿'
  Object.assign(handle.style, { touchAction: 'none', cursor: 'grab' })
  let origin: Position | undefined
  handle.onpointerdown = event => {
    event.preventDefault()
    const rect = bar.getBoundingClientRect()
    origin = { x: event.clientX - rect.x, y: event.clientY - rect.y }
    handle.setPointerCapture(event.pointerId)
    dragging = true
  }
  handle.onpointermove = event => {
    if (origin) position = clamp({ x: event.clientX - origin.x, y: event.clientY - origin.y }, bar)
  }
  handle.onlostpointercapture = () => {
    origin = undefined
    dragging = false
  }
  handle.onkeydown = event => {
    const dx = event.key === 'ArrowLeft' ? -12 : event.key === 'ArrowRight' ? 12 : 0
    const dy = event.key === 'ArrowUp' ? -12 : event.key === 'ArrowDown' ? 12 : 0
    if (!dx && !dy) return
    event.preventDefault()
    const { x, y } = bar.getBoundingClientRect()
    position = clamp({ x: x + dx, y: y + dy }, bar)
  }
  const markers = editorButton(copy(hidden ? 'show' : 'hide'), 'browser-annotation-markers')
  markers.textContent = markers.ariaLabel
  markers.setAttribute('aria-pressed', String(hidden))
  markers.onclick = toggle
  const hint = document.createElement('span')
  hint.textContent = copy('space')
  hint.style.opacity = '.68'
  bar.append(handle, markers, hint)
  if (!window.getSelection()?.isCollapsed) {
    const button = editorButton(copy('select'), 'browser-annotation-text')
    button.textContent = button.ariaLabel
    button.onmousedown = event => event.preventDefault()
    button.onclick = select
    bar.append(button)
  }
  if (position)
    queueMicrotask(() => {
      if (bar.isConnected && position) position = clamp(position, bar)
    })
  return bar
}
