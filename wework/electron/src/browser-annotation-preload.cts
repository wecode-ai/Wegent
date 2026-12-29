import { annotationToolbar, toolbarDragging } from './browser-annotation/toolbar.js'
import { setAnnotationLocale } from './browser-annotation/copy.js'
import {
  selectedTextAnchor,
  resolveTextAnchor,
  invalidateTextLocations,
  releaseUnusedRanges,
} from './browser-annotation/text-selection.js'
import { siteSuggestion } from './browser-annotation/site-suggestions.js'
import {
  MarkerScroll,
  type Marker,
  type MarkerMovement,
} from './browser-annotation/marker-scroll.js'
import { ipcRenderer } from 'electron'
import { installBrowserPasswords } from './browser-password-preload.js'
import { trackFramePasswords } from './browser-password-fields.js'
import {
  AnnotationPreview,
  DESIGN_ATTRIBUTE,
  DESIGN_STYLE_ATTRIBUTE,
} from './browser-annotation/preview.js'
import {
  anchorFor,
  designValuesFor,
  isVisible,
  queryAnchorSelector,
} from './browser-annotation/anchors.js'
import type {
  Anchor,
  Rect,
  RuntimeState,
  RuntimeCommand,
  RuntimeComment,
} from './browser-annotation/types.js'
import { bindButtonActivation, createAnnotationEditor } from './browser-annotation/editor.js'
const ROOT_ID = '__wework_browser_annotation_root__'
const MARKER_ATTRIBUTE = 'data-wework-browser-annotation-marker'
const SELECTION_ATTRIBUTE = 'data-wework-browser-annotation-selection'
const INTERACTION_LAYER_ATTRIBUTE = 'data-wework-browser-annotation-interaction-layer'
const HOVER_ATTRIBUTE = 'data-wework-browser-annotation-hover'
const CURSOR_ATTRIBUTE = 'data-wework-browser-annotation-cursor'
const ANNOTATION_BLUE = '#0069fb'
const ANNOTATION_CURSOR = {
  fill: '#0285FF',
  height: 25,
  hotspotX: 13,
  hotspotY: 12,
  path: 'M12.6504 0.824799C6.21496 0.824799 0.825466 5.77554 0.825195 12.0885C0.825245 14.2375 1.46183 16.2421 2.55176 17.943L2.02148 20.235L1.99316 20.3756C1.77603 21.655 2.78945 22.7791 4.02832 22.7691L4.0791 22.8209L4.53418 22.7047L7.12305 22.0426C8.77593 22.8778 10.6577 23.3531 12.6504 23.3531C19.086 23.3531 24.4754 18.4014 24.4756 12.0885C24.4753 5.77554 19.0858 0.824799 12.6504 0.824799Z',
  stroke: 'white',
  strokeWidth: 1.65,
  width: 26,
} as const
const pageSessionId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
let state: RuntimeState = { mode: 'off', draft: null, comments: [], originalView: false }
let rootHost: HTMLElement | null = null
let shadowRoot: ShadowRoot | null = null
let renderTimer: ReturnType<typeof setTimeout> | null = null
let interacting = false
let hiddenMarkers = false
let observer: MutationObserver | undefined
let disconnectLayout: (() => void) | undefined
let draftAnchor: Anchor | null = null
let hoveredElement: Element | null = null
let selecting = false
let pointerPosition: { x: number; y: number } | null = null
let pendingPageClick: { x: number; y: number } | null = null
let markerLayer: HTMLElement | undefined
let markerScroll: MarkerScroll | undefined
let submittedDraft: { identity: string; textId?: string } | null = null
const design = new AnnotationPreview()
let invalidTargets = new Set<string>()
let geometryFrame: number | undefined
let structuralChange = false

function emit(type: string, payload: Record<string, unknown> = {}) {
  ipcRenderer.send('wework:browser-annotation-event', {
    type,
    pageSessionId,
    pageUrl: location.href,
    ...payload,
  })
}

function ensureRoot() {
  if (rootHost?.isConnected && shadowRoot) return shadowRoot
  rootHost = document.createElement('div')
  rootHost.id = ROOT_ID
  Object.assign(rootHost.style, {
    inset: '0',
    pointerEvents: 'none',
    position: 'fixed',
    zIndex: '2147483647',
  })
  shadowRoot = rootHost.attachShadow({ mode: 'closed' })
  document.documentElement.append(rootHost)
  return shadowRoot
}

function markerButton(comment: RuntimeComment, anchor: Anchor, element: Element): Marker {
  const { point } = (anchor.kind === 'element' && anchor.siteSuggestion) || {}
  const { x, y, width, height } = anchor.kind === 'text' ? anchor.selectionRects[0] : anchor.rect
  const left = x + width * (point?.x ?? 1) - 12
  const top = y + height * (point?.y ?? 0) - 12
  const marker = document.createElement('button')
  marker.type = 'button'
  marker.textContent = String(comment.number)
  marker.dataset.testid = 'browser-annotation-marker-' + comment.id
  marker.setAttribute(MARKER_ATTRIBUTE, '')
  marker.setAttribute('data-annotation-id', comment.id)
  marker.setAttribute('aria-label', `Browser annotation ${comment.number}`)
  marker.setAttribute('aria-expanded', 'false')
  Object.assign(marker.style, {
    alignItems: 'center',
    background: ANNOTATION_BLUE,
    border: '2px solid white',
    borderRadius: '999px',
    boxShadow: '0 2px 8px rgba(0,0,0,.24)',
    color: 'white',
    cursor: 'pointer',
    display: 'flex',
    font: '600 12px system-ui, sans-serif',
    height: '24px',
    justifyContent: 'center',
    padding: '0',
    pointerEvents: 'auto',
    position: 'absolute',
    width: '24px',
  })
  bindButtonActivation(marker, () => {
    // Scrolling translates the layer without rewriting the anchor payload.
    if (anchor.kind === 'text') {
      draftAnchor = resolveTextAnchor(anchor)?.anchor ?? null
    } else if (element.isConnected) {
      draftAnchor = { ...anchorFor(element), siteSuggestion: anchor.siteSuggestion }
    } else draftAnchor = null
    scheduleRender()
    if (!draftAnchor) return
    marker.setAttribute('aria-expanded', 'true')
    emit('open-comment', {
      commentId: comment.id,
      anchor: draftAnchor,
      designValues: draftAnchor.kind === 'element' ? designValuesFor(element) : {},
    })
  })
  return { button: marker, x: left, y: top }
}

function selectionOutline(rect: Rect) {
  const outline = document.createElement('div')
  outline.setAttribute(SELECTION_ATTRIBUTE, '')
  Object.assign(outline.style, {
    background: 'rgba(0, 105, 251, .08)',
    border: `2px solid ${ANNOTATION_BLUE}`,
    borderRadius: '6px',
    boxSizing: 'border-box',
    height: `${rect.height}px`,
    left: `${rect.x}px`,
    pointerEvents: 'none',
    position: 'absolute',
    top: `${rect.y}px`,
    width: `${rect.width}px`,
  })
  return outline
}

function hoverOutline(element: Element) {
  const rect = element.getBoundingClientRect()
  const outline = document.createElement('div')
  outline.setAttribute(HOVER_ATTRIBUTE, '')
  Object.assign(outline.style, {
    background: 'rgba(0, 105, 251, .03)',
    border: `2px solid ${ANNOTATION_BLUE}`,
    boxShadow: 'inset 0 0 0 1px rgba(255, 255, 255, .28)',
    boxSizing: 'border-box',
    height: `${rect.height}px`,
    left: `${rect.left}px`,
    pointerEvents: 'none',
    position: 'fixed',
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    zIndex: '1',
  })
  return outline
}

function annotationCursor(point: { x: number; y: number }) {
  const cursor = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  cursor.setAttribute(CURSOR_ATTRIBUTE, '')
  cursor.setAttribute('aria-hidden', 'true')
  cursor.setAttribute('height', String(ANNOTATION_CURSOR.height))
  cursor.setAttribute('viewBox', `0 0 ${ANNOTATION_CURSOR.width} ${ANNOTATION_CURSOR.height}`)
  cursor.setAttribute('width', String(ANNOTATION_CURSOR.width))
  Object.assign(cursor.style, {
    display: 'block',
    height: `${ANNOTATION_CURSOR.height}px`,
    left: `${point.x - ANNOTATION_CURSOR.hotspotX}px`,
    pointerEvents: 'none',
    position: 'fixed',
    top: `${point.y - ANNOTATION_CURSOR.hotspotY}px`,
    width: `${ANNOTATION_CURSOR.width}px`,
    zIndex: '2',
  })
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', ANNOTATION_CURSOR.path)
  path.setAttribute('fill', ANNOTATION_CURSOR.fill)
  path.setAttribute('stroke', ANNOTATION_CURSOR.stroke)
  path.setAttribute('stroke-width', String(ANNOTATION_CURSOR.strokeWidth))
  cursor.append(path)
  return cursor
}

function targetBelowInteractionLayer(layer: HTMLElement, point: { x: number; y: number }) {
  layer.style.pointerEvents = 'none'
  try {
    const target = deepestElementAtPoint(point.x, point.y)
    return target ? annotationTarget(target) : null
  } finally {
    layer.style.pointerEvents = 'auto'
  }
}

function interactionLayer() {
  const layer = document.createElement('div')
  layer.setAttribute(INTERACTION_LAYER_ATTRIBUTE, '')
  Object.assign(layer.style, {
    cursor: 'none',
    inset: '0',
    pointerEvents: 'auto',
    position: 'fixed',
    touchAction: 'pan-x pan-y',
    zIndex: '0',
  })
  let start:
    | { x: number; y: number; id: number; target: Element | null; caret: CaretPosition | null }
    | undefined
  let dragged = false
  let frame: number | undefined
  const caret = (x: number, y: number) => {
    layer.style.pointerEvents = 'none'
    try {
      const result = document.caretPositionFromPoint(x, y)
      return result?.offsetNode.nodeType === Node.TEXT_NODE &&
        result.offsetNode.getRootNode() === document
        ? result
        : null
    } finally {
      layer.style.pointerEvents = 'auto'
    }
  }
  let dragFrame: number | undefined
  let pendingDrag: { pointerId: number; clientX: number; clientY: number } | null = null
  const cancelPendingDrag = () => {
    pendingDrag = null
    if (dragFrame !== undefined) {
      cancelAnimationFrame(dragFrame)
      dragFrame = undefined
    }
  }
  const extend = (point: { pointerId: number; clientX: number; clientY: number }) => {
    if (!start?.caret || point.pointerId !== start.id) return
    if (!dragged && Math.hypot(point.clientX - start.x, point.clientY - start.y) < 4) return
    const end = caret(point.clientX, point.clientY)
    if (!end) return
    dragged = true
    getSelection()?.setBaseAndExtent(
      start.caret.offsetNode,
      start.caret.offset,
      end.offsetNode,
      end.offset
    )
  }
  layer.addEventListener('pointermove', event => {
    if (!event.isTrusted) return
    if (start) {
      pendingDrag = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY }
      if (dragFrame === undefined) {
        dragFrame = requestAnimationFrame(() => {
          dragFrame = undefined
          const next = pendingDrag
          pendingDrag = null
          if (next && start) extend(next)
        })
      }
      return
    }
    pointerPosition = { x: event.clientX, y: event.clientY }
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      if (!pointerPosition || !layer.isConnected || start || !shadowRoot) return
      const target = targetBelowInteractionLayer(layer, pointerPosition)
      if (target !== hoveredElement) {
        shadowRoot.querySelector('[' + HOVER_ATTRIBUTE + ']')?.remove()
        hoveredElement = target
        if (target) shadowRoot.append(hoverOutline(target))
      }
      const cursor = shadowRoot.querySelector<SVGSVGElement>('[' + CURSOR_ATTRIBUTE + ']')
      if (!cursor) shadowRoot.append(annotationCursor(pointerPosition))
      else {
        cursor.style.left = pointerPosition.x - ANNOTATION_CURSOR.hotspotX + 'px'
        cursor.style.top = pointerPosition.y - ANNOTATION_CURSOR.hotspotY + 'px'
      }
    })
  })
  layer.addEventListener('pointerdown', event => {
    if (!event.isTrusted || event.button !== 0 || draftAnchor || !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const point = { x: event.clientX, y: event.clientY }
    const target = targetBelowInteractionLayer(layer, point)
    start = { ...point, id: event.pointerId, target, caret: caret(point.x, point.y) }
    selecting = true
    dragged = false
    layer.setPointerCapture(event.pointerId)
  })
  layer.addEventListener('lostpointercapture', () => {
    cancelPendingDrag()
    if (!start) return
    start = undefined
    selecting = false
    scheduleRender()
  })
  layer.addEventListener('pointerup', event => {
    if (!event.isTrusted || !start || start.id !== event.pointerId) return
    cancelPendingDrag()
    event.preventDefault()
    event.stopPropagation()
    extend(event)
    const { target, x, y } = start
    start = undefined
    selecting = false
    pendingPageClick = { x: event.clientX, y: event.clientY }
    setTimeout(() => {
      pendingPageClick = null
    }, 0)
    if (dragged) {
      if (!selectText()) scheduleRender()
    } else if (target?.isConnected) selectElement(target, { x, y })
  })
  return layer
}

function closeDraftLocally() {
  state = { ...state, draft: null }
  draftAnchor = null
  syncEditorState(null)
  renderImmediately()
}

let previewFrame: number | undefined
const {
  preview,
  editorIdentity,
  editorFocusSnapshot,
  restoreEditorFocus,
  editorPanel,
  syncEditorState,
} = createAnnotationEditor(
  emit,
  renderImmediately,
  closeDraftLocally,
  id => {
    submittedDraft = {
      identity: id,
      textId: draftAnchor?.kind === 'text' ? draftAnchor.textId : undefined,
    }
  },
  () => {
    if (previewFrame === undefined)
      previewFrame = requestAnimationFrame(() => {
        previewFrame = undefined
        if (state.draft) {
          design.update(preview(state.draft))
          if (observer) invalidateTextLocations(observer.takeRecords())
          refreshMarkers(false)
        }
      })
  }
)
function render() {
  renderTimer = null
  if (selecting) return
  if (geometryFrame !== undefined) cancelAnimationFrame(geometryFrame)
  geometryFrame = undefined
  structuralChange = false
  const root = ensureRoot()
  const focusSnapshot = editorFocusSnapshot(root)
  root.replaceChildren()
  syncEditorState(state.draft)
  retainActiveRanges()
  observePage()
  design.sync(state, preview)
  if (observer) invalidateTextLocations(observer.takeRecords())
  if (state.mode !== 'off' && !draftAnchor && !interacting) {
    root.append(interactionLayer())
    if (hoveredElement?.isConnected && isVisible(hoveredElement)) {
      root.append(hoverOutline(hoveredElement))
    } else {
      hoveredElement = null
    }
    if (pointerPosition) root.append(annotationCursor(pointerPosition))
  } else {
    hoveredElement = null
    pointerPosition = null
  }
  markers.clear()
  markerLayer = document.createElement('div')
  root.append(markerLayer)
  refreshMarkers(true)
  if (state.mode !== 'off' && !draftAnchor && !interacting) {
    root.append(
      annotationToolbar(
        hiddenMarkers,
        () => {
          hiddenMarkers = !hiddenMarkers
          renderImmediately()
        },
        () => selectText()
      )
    )
  }
  if (state.draft) root.append(editorPanel(state.draft))
  restoreEditorFocus(root, focusSnapshot)
}

const markers = new Map<
  string,
  { group: HTMLElement; marker?: Marker; rects: Rect[]; element: Element }
>()
function drawMarker(
  rects: Rect[],
  element: Element,
  anchor: Anchor,
  movement: MarkerMovement,
  comment?: RuntimeComment
) {
  const key = comment?.id ?? 'draft'
  const previous = markers.get(key)
  const group = previous?.group ?? document.createElement('div')
  if (
    previous &&
    previous.element === element &&
    previous.rects.length === rects.length &&
    previous.rects.every(
      ({ x, y, width, height }, i) =>
        x === rects[i].x &&
        y === rects[i].y &&
        width === rects[i].width &&
        height === rects[i].height
    )
  ) {
    movement.add(group, previous.marker)
    return
  }
  const nodes = document.createDocumentFragment()
  if (!comment || anchor.kind === 'text')
    for (const rect of rects) nodes.append(selectionOutline(rect))
  group.replaceChildren(nodes)
  previous?.marker?.button.remove()
  const marker = comment ? markerButton(comment, anchor, element) : undefined
  movement.add(group, marker)
  markers.set(key, { group, rects, element, marker })
}

function removeMarker(key: string) {
  const previous = markers.get(key)
  previous?.group.remove()
  previous?.marker?.button.remove()
  markers.delete(key)
}

function hasLivePreviews() {
  return (
    !state.originalView &&
    state.comments.some(comment => comment.designChanges.length > 0 || comment.textChange !== null)
  )
}

function canonicalAnchorUrl(value: string) {
  try {
    const url = new URL(value)
    url.hash = ''
    return url.toString()
  } catch {
    return value
  }
}

function sameStringArray(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameAnchorIdentity(left: Anchor, right: Anchor): boolean {
  if (left.kind === 'text' || right.kind === 'text') {
    return (
      left.kind === 'text' &&
      right.kind === 'text' &&
      left.textId === right.textId &&
      left.selectedText === right.selectedText
    )
  }
  return (
    canonicalAnchorUrl(left.pageUrl) === canonicalAnchorUrl(right.pageUrl) &&
    left.frameUrl === right.frameUrl &&
    sameStringArray(left.framePath, right.framePath) &&
    left.selector === right.selector &&
    sameStringArray(left.elementPath, right.elementPath) &&
    left.tagName === right.tagName &&
    left.role === right.role &&
    left.name === right.name &&
    left.title === right.title &&
    left.immediateText === right.immediateText &&
    left.nearbyText === right.nearbyText &&
    left.fixedPosition === right.fixedPosition &&
    sameStringArray(
      left.scrollContainers.map(container => container.selector),
      right.scrollContainers.map(container => container.selector)
    )
  )
}

function retainActiveRanges() {
  // The host keeps saved comments when annotation mode closes, including
  // after a quick save. Their exact ranges belong to the comments, not the UI.
  const activeRanges = new Set<string>()
  for (const { anchor } of state.comments)
    if (anchor.kind === 'text') activeRanges.add(anchor.textId)
  if (draftAnchor?.kind === 'text') activeRanges.add(draftAnchor.textId)
  // The editor closes before the host publishes the saved comment. Keep the
  // exact selection until that sync, even if its text occurs more than once.
  if (submittedDraft?.textId) activeRanges.add(submittedDraft.textId)
  releaseUnusedRanges(activeRanges)
}

function refreshMarkers(notify: boolean) {
  const previous = markerScroll
  previous?.dispose()
  markerScroll = undefined
  if (!markerLayer?.isConnected || (!draftAnchor && state.mode === 'off')) return
  // Read geometry before touching the overlay so each write cannot force
  // another layout when measuring the next selection.
  const scroll = new MarkerScroll(markerLayer, previous, () => scheduleGeometry())
  const changes: Array<() => void> = []
  const place = (rects: Rect[], element: Element, anchor: Anchor, comment?: RuntimeComment) => {
    const movement = scroll.movement(element, anchor.kind === 'text')
    changes.push(() => drawMarker(rects, element, anchor, movement, comment))
  }
  if (draftAnchor?.kind === 'text') {
    const resolved = resolveTextAnchor(draftAnchor, true, scroll.waitForSlot)
    if (resolved) place(resolved.anchor.selectionRects, resolved.scope, resolved.anchor)
    else changes.push(() => removeMarker('draft'))
  } else if (draftAnchor) {
    const selectedElement = design.draft ?? queryAnchorSelector(draftAnchor.selector)
    if (selectedElement?.isConnected)
      place([selectedElement.getBoundingClientRect()], selectedElement, draftAnchor)
    else changes.push(() => removeMarker('draft'))
  }
  const unresolved: string[] = []
  const resolved: Array<{ commentId: string; anchor: Anchor }> = []
  let anchorsChanged = false
  const showMarkers = state.mode !== 'off' && !hiddenMarkers && !interacting
  for (const comment of state.comments) {
    const { anchor } = comment
    if (anchor.kind === 'text') {
      const current = resolveTextAnchor(anchor, showMarkers, scroll.waitForSlot)
      if (!current) {
        unresolved.push(comment.id)
        changes.push(() => removeMarker(comment.id))
        continue
      }
      if (showMarkers) place(current.anchor.selectionRects, current.scope, current.anchor, comment)
      if (notify) {
        resolved.push({ commentId: comment.id, anchor: current.anchor })
        if (!sameAnchorIdentity(anchor, current.anchor)) anchorsChanged = true
      }
      continue
    }
    const element = design.element(comment.id)
    if (!element?.isConnected) {
      unresolved.push(comment.id)
      changes.push(() => removeMarker(comment.id))
      continue
    }
    const current = notify ? anchorFor(element) : null
    if (showMarkers) {
      const rect = current?.rect ?? element.getBoundingClientRect()
      place([rect], element, { ...anchor, rect }, comment)
    }
    if (current) {
      resolved.push({ commentId: comment.id, anchor: current })
      if (!sameAnchorIdentity(anchor, current)) anchorsChanged = true
    }
  }
  markerScroll = scroll
  for (const change of changes) change()
  scroll.prepare()
  if (!notify) return
  const unresolvedChanged =
    invalidTargets.size !== unresolved.length || unresolved.some(id => !invalidTargets.has(id))
  if (!anchorsChanged && !unresolvedChanged) return
  invalidTargets = new Set(unresolved)
  emit('anchors-updated', { unresolvedIds: unresolved, anchors: resolved })
}

function scheduleRender() {
  if (
    toolbarDragging() ||
    selecting ||
    renderTimer !== null ||
    (state.mode === 'off' && !state.comments.length && !state.draft)
  )
    return
  renderTimer = setTimeout(render, 0)
}

function renderImmediately() {
  if (renderTimer !== null) {
    clearTimeout(renderTimer)
    renderTimer = null
  }
  render()
}

function isInternalMutationNode(node: Node) {
  const parentElement = node.parentElement
  return (
    node === rootHost ||
    (shadowRoot !== null && (node === shadowRoot || shadowRoot.contains(node))) ||
    (node instanceof HTMLStyleElement && node.hasAttribute(DESIGN_STYLE_ATTRIBUTE)) ||
    (parentElement instanceof HTMLStyleElement &&
      parentElement.hasAttribute(DESIGN_STYLE_ATTRIBUTE))
  )
}

function shouldRenderForMutation(mutation: MutationRecord) {
  if (mutation.attributeName === 'slot' && mutation.target instanceof Element) {
    return markerScroll?.slotChanged(mutation.target) === true
  }
  if (
    mutation.type === 'attributes' &&
    mutation.attributeName === DESIGN_ATTRIBUTE &&
    mutation.target instanceof Element
  ) {
    return false
  }
  if (isInternalMutationNode(mutation.target)) return false
  if (mutation.type !== 'childList') return true
  const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes]
  return changedNodes.some(node => !isInternalMutationNode(node))
}

function deepestElementAtPoint(x: number, y: number): Element | null {
  let element = document.elementFromPoint(x, y)
  while (element?.shadowRoot) {
    const nested = element.shadowRoot.elementFromPoint(x, y)
    if (!nested || nested === element) break
    element = nested
  }
  return element
}

function composedParentElement(element: Element) {
  if (element.parentElement) return element.parentElement
  const root = element.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}

function isPreferredAnnotationTarget(element: Element) {
  return (
    ['a', 'button', 'input', 'textarea', 'select', 'label', 'img'].includes(element.localName) ||
    element.hasAttribute('role')
  )
}

function annotationTarget(element: Element) {
  let current: Element | null = element
  let fallback: Element | null = null
  while (current && current !== document.body && current !== document.documentElement) {
    if (current === rootHost || rootHost?.contains(current)) return null
    if (isVisible(current)) {
      fallback ??= current
      if (isPreferredAnnotationTarget(current)) return current
    }
    current = composedParentElement(current)
  }
  return fallback
}

function selectText(point?: { x: number; y: number }) {
  const anchor = selectedTextAnchor(point)
  if (!anchor) return false
  draftAnchor = anchor
  hoveredElement = null
  pointerPosition = null
  emit('create-draft', { anchor, designValues: {} })
  return true
}

function selectElement(element: Element, point?: { x: number; y: number }) {
  const target =
    state.allowSiteSuggestions && element.hasAttribute('data-wework-annotation')
      ? element
      : annotationTarget(element)
  if (!target) return
  const anchor = anchorFor(target)
  if (state.allowSiteSuggestions) anchor.siteSuggestion = siteSuggestion(target, point)
  hoveredElement = null
  pointerPosition = null
  draftAnchor = anchor
  scheduleRender()
  emit('create-draft', {
    anchor,
    designValues: designValuesFor(target),
    markerPoint: point ?? {
      x: anchor.rect.x + anchor.rect.width,
      y: anchor.rect.y,
    },
  })
}

if (window.top !== window) {
  trackFramePasswords(window)
} else {
  installBrowserPasswords()
  document.addEventListener(
    'keydown',
    event => {
      if (state.mode === 'off' || !event.isTrusted) return
      if (
        event.code === 'Space' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.isComposing
      ) {
        if (
          (rootHost && event.composedPath().includes(rootHost)) ||
          (event.target instanceof Element &&
            event.target.closest(
              'input,textarea,button,select,[contenteditable=true],[role=textbox]'
            ))
        )
          return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!interacting) {
          interacting = true
          renderImmediately()
        }
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (state.draft) {
        emit('close-draft')
        closeDraftLocally()
        return
      }
      emit('stop-annotation')
    },
    true
  )

  function endInteraction() {
    if (selecting) {
      selecting = false
      scheduleRender()
    }
    if (interacting) {
      interacting = false
      renderImmediately()
    }
  }
  window.addEventListener('blur', endInteraction)
  window.addEventListener(
    'keyup',
    event => {
      if (event.code === 'Space' && event.isTrusted) endInteraction()
    },
    true
  )
  document.addEventListener(
    'click',
    event => {
      if (state.mode === 'off' || interacting || !event.isTrusted) return
      const path = event.composedPath()
      if (rootHost && path.includes(rootHost)) return
      if (
        pendingPageClick &&
        Math.abs(pendingPageClick.x - event.clientX) < 1 &&
        Math.abs(pendingPageClick.y - event.clientY) < 1
      ) {
        pendingPageClick = null
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      const target = path.find(candidate => candidate instanceof Element) as Element | undefined
      if (!target) return
      event.preventDefault()
      event.stopImmediatePropagation()
      selectElement(target, { x: event.clientX, y: event.clientY })
    },
    true
  )

  document.addEventListener(
    'pointerleave',
    () => {
      if (!hoveredElement && !pointerPosition) return
      hoveredElement = null
      pointerPosition = null
      scheduleRender()
    },
    true
  )
}

function scheduleGeometry(event?: Event) {
  if (event && !draftAnchor && (state.mode === 'off' || hiddenMarkers || interacting)) return
  if (event?.type === 'scroll') {
    markerScroll?.scroll(event.target)
    return
  }
  if (!draftAnchor && state.mode === 'off' && !hasLivePreviews()) return
  if (geometryFrame !== undefined || selecting || (!state.comments.length && !draftAnchor)) return
  geometryFrame = requestAnimationFrame(() => {
    geometryFrame = undefined
    if (!rootHost?.isConnected) {
      renderImmediately()
      return
    }
    if (structuralChange && (design.hasDetachedTargets() || invalidTargets.size)) {
      design.sync(state, preview)
      if (observer) invalidateTextLocations(observer.takeRecords())
    }
    structuralChange = false
    refreshMarkers(true)
  })
}

if (window.top === window) {
  for (const eventName of ['scroll', 'resize'])
    globalThis.addEventListener(eventName, scheduleGeometry, true)
  globalThis.visualViewport?.addEventListener('scroll', scheduleGeometry)
  globalThis.visualViewport?.addEventListener('resize', scheduleGeometry)

  ipcRenderer.on(
    'wework:browser-annotation-command',
    (_event: unknown, command: RuntimeCommand) => {
      if (command.type === 'sync' && command.state) {
        setAnnotationLocale(command.state.locale ?? navigator.language)
        const starting = state.mode === 'off' && command.state.mode !== 'off'
        const incomingDraftIdentity = command.state.draft
          ? editorIdentity(command.state.draft)
          : null
        if (submittedDraft && incomingDraftIdentity === submittedDraft.identity) {
          state = { ...command.state, draft: null }
        } else {
          submittedDraft = null
          state = command.state
        }
        draftAnchor = state.draft?.anchor ?? null
        if (state.mode === 'off') {
          selecting = false
          interacting = false
          hiddenMarkers = false
          hoveredElement = null
          pointerPosition = null
        }
        if (
          state.mode !== 'off' &&
          !draftAnchor &&
          (starting || command.point) &&
          selectText(command.point ?? undefined)
        )
          return
        if (command.point) {
          const target = deepestElementAtPoint(command.point.x, command.point.y)
          if (target) {
            selectElement(target, command.point)
            return
          }
        }
        renderImmediately()
        if (command.renderRequestId !== null && command.renderRequestId !== undefined) {
          emit('runtime-rendered', { renderRequestId: command.renderRequestId })
        }
      }
    }
  )
}

function observeLayout() {
  let active = true
  // Late images and fonts can move the page without a mutation. Observe actual
  // shifts so loading a fixed-size resource never rescans the annotations.
  const layoutObserver = new PerformanceObserver(list => {
    if (!active) return
    for (const entry of list.getEntries()) {
      const { sources } = entry as PerformanceEntry & { sources: Array<{ node: Node | null }> }
      if (sources.some(({ node }) => node && !isInternalMutationNode(node))) {
        scheduleGeometry()
        return
      }
    }
  })
  layoutObserver.observe({ type: 'layout-shift' })

  // Shifts only cover visible content. A resource below the fold can resize
  // the document before its annotations scroll into view.
  const page = document.documentElement
  let { offsetWidth, offsetHeight } = page
  const sizes = new ResizeObserver(() => {
    if (!active || (offsetWidth === page.offsetWidth && offsetHeight === page.offsetHeight)) return
    offsetWidth = page.offsetWidth
    offsetHeight = page.offsetHeight
    scheduleGeometry()
  })
  sizes.observe(page, { box: 'border-box' })
  return () => {
    active = false
    layoutObserver.disconnect()
    sizes.disconnect()
  }
}

function observePage() {
  const visible = draftAnchor || (state.mode !== 'off' && !hiddenMarkers && !interacting)
  if (visible && (state.comments.length || draftAnchor)) disconnectLayout ??= observeLayout()
  else {
    disconnectLayout?.()
    disconnectLayout = undefined
  }
  const needsObservation =
    state.mode !== 'off'
      ? Boolean(state.comments.length || state.draft || submittedDraft?.textId)
      : Boolean(state.draft || hasLivePreviews())
  if (!needsObservation) {
    // A missing selector can become resolvable while page observation is off.
    if (observer) invalidateTextLocations()
    observer?.disconnect()
    observer = undefined
    return
  }
  if (observer) return
  observer = new MutationObserver(mutations => {
    if (!mutations.some(shouldRenderForMutation)) return
    invalidateTextLocations(mutations)
    if (mutations.some(mutation => mutation.type === 'childList')) structuralChange = true
    scheduleGeometry()
  })
  observer.observe(document.documentElement, {
    characterData: true,
    attributes: true,
    attributeFilter: [
      'class',
      'id',
      'name',
      'slot',
      'data-testid',
      'aria-label',
      'hidden',
      'style',
    ],
    childList: true,
    subtree: true,
  })
}

function initializeRuntime() {
  ensureRoot()
  emit('runtime-ready', {
    title: document.title,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      devicePixelRatio,
    },
  })
}

if (window.top === window) {
  if (document.documentElement) initializeRuntime()
  else document.addEventListener('DOMContentLoaded', initializeRuntime, { once: true })
}
