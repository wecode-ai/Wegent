import { annotationId, queryAnchorSelector, selectorFor } from './anchors.js'
import type { Rect, TextAnchor } from './types.js'

interface TextLocation {
  scope: Element | null
  revision: number
  range: Range | null
  endpoints: StaticRange | null
  raw: string
}
const live = new Map<string, TextLocation>()

interface ScopeWatch {
  observer: MutationObserver
  revision: number
  users: number
}
const watches = new WeakMap<Element, ScopeWatch>()
let selectorRevision = 0

// Observe the selected container itself. Its contents can change while an
// ancestor is detached, and moving the container alone does not change them.
function retainScope(scope: Element) {
  let watch = watches.get(scope)
  if (!watch) {
    const observer = new MutationObserver(() => {
      const current = watches.get(scope)
      if (current?.observer === observer) current.revision++
    })
    observer.observe(scope, {
      subtree: true,
      characterData: true,
      childList: true,
      attributeFilter: ['hidden'],
    })
    watch = { observer, revision: 0, users: 0 }
    watches.set(scope, watch)
  }
  watch.users++
}

function releaseScope(scope: Element) {
  const watch = watches.get(scope)!
  if (--watch.users > 0) return
  watch.observer.disconnect()
  watches.delete(scope)
}

function scopeRevision(scope: Element) {
  const watch = watches.get(scope)!
  // Rendering can run synchronously before the observer's microtask.
  if (watch.observer.takeRecords().length) watch.revision++
  return watch.revision
}

export function invalidateTextLocations(records?: MutationRecord[]) {
  if (!live.size) return
  if (
    !records ||
    records.some(
      record =>
        record.type === 'childList' ||
        (record.type === 'attributes' &&
          ['class', 'id', 'name', 'data-testid', 'aria-label'].includes(record.attributeName ?? ''))
    )
  )
    selectorRevision++
}

function remember(id: string, scope: Element | null, range: Range | null, raw: string) {
  const previous = live.get(id)?.scope
  if (previous !== scope) {
    if (previous) releaseScope(previous)
    if (scope) retainScope(scope)
  }
  const revision = scope ? scopeRevision(scope) : selectorRevision
  live.set(id, { scope, revision, range, endpoints: range && new StaticRange(range), raw })
}

export function releaseUnusedRanges(used: Set<string>) {
  for (const [id, location] of live) {
    if (used.has(id)) continue
    if (location.scope) releaseScope(location.scope)
    live.delete(id)
  }
}
function snapshot(rect: DOMRect): Rect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}
function geometry(range: Range) {
  const selectionRects = Array.from(range.getClientRects())
    .filter(r => r.width > 0 && r.height > 0)
    .slice(0, 256)
    .map(snapshot)
  return selectionRects.length
    ? { rect: snapshot(range.getBoundingClientRect()), selectionRects }
    : null
}
export function selectedTextAnchor(point?: { x: number; y: number }): TextAnchor | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const container = range.commonAncestorContainer
  const element = container instanceof Element ? container : container.parentElement
  if (
    !element ||
    element.closest('input,textarea,[contenteditable="true"]') ||
    element.getRootNode() !== document
  )
    return null
  // Selection serializes rendered line breaks, including <br> and block boundaries.
  const selectedText = selection.toString()
  const raw = range.toString()
  if (!selectedText.trim() || !raw.trim() || selectedText.length > 16384 || raw.length > 16384)
    return null
  const bounds = geometry(range)
  if (
    !bounds ||
    (point &&
      !bounds.selectionRects.some(
        r =>
          point.x >= r.x - 3 &&
          point.y >= r.y - 3 &&
          point.x <= r.x + r.width + 3 &&
          point.y <= r.y + r.height + 3
      ))
  )
    return null
  const textId = annotationId()
  remember(textId, element, range.cloneRange(), raw)
  return {
    kind: 'text',
    pageUrl: location.href,
    frameUrl: location.href,
    framePath: [],
    selector: selectorFor(element),
    textId,
    selectedText,
    ...bounds,
  }
}

function findRange(element: Element, selected: string) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  let length = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.parentElement?.closest('script,style,input,textarea,[hidden]')) continue
    nodes.push(node)
    length += node.length
    if (length > 250000 || nodes.length > 4096) return null
  }
  const text = nodes.map(item => item.data).join('')
  const start = text.indexOf(selected)
  if (start < 0 || text.indexOf(selected, start + 1) !== -1) return null
  const end = start + selected.length
  const range = document.createRange()
  let offset = 0
  for (const node of nodes) {
    const next = offset + node.length
    if (offset <= start && start < next) range.setStart(node, start - offset)
    if (offset < end && end <= next) {
      range.setEnd(node, end - offset)
      return range.toString() === selected ? range : null
    }
    offset = next
  }
  return null
}

function validEndpoint(scope: Element, node: Node, offset: number) {
  return (
    scope.contains(node) &&
    offset <= (node instanceof CharacterData ? node.length : node.childNodes.length)
  )
}

export function resolveTextAnchor(
  anchor: TextAnchor,
  measure = true,
  onMissingGeometry?: (scope: Element) => void
) {
  const cached = live.get(anchor.textId)
  if (cached && !cached.scope && cached.revision === selectorRevision) return null
  let range = cached?.range
  let scope = cached?.scope
  const unchanged = cached && scope?.isConnected && scopeRevision(scope) === cached.revision
  // Moving a container collapses the live range into its former parent. An
  // unrelated edit can leave both endpoints intact. Verify the text below.
  if (range?.collapsed && cached?.endpoints && scope?.isConnected) {
    const { startContainer, startOffset, endContainer, endOffset } = cached.endpoints
    if (
      unchanged ||
      (validEndpoint(scope, startContainer, startOffset) &&
        validEndpoint(scope, endContainer, endOffset))
    ) {
      range.setStart(startContainer, startOffset)
      range.setEnd(endContainer, endOffset)
    }
  }
  if (!unchanged) {
    const raw = cached?.raw ?? anchor.selectedText
    const rangeDisconnected = Boolean(
      range && (!range.startContainer.isConnected || !range.endContainer.isConnected)
    )
    if (!scope?.isConnected || !range || rangeDisconnected || range.toString() !== raw) {
      if (!scope?.isConnected) scope = queryAnchorSelector(anchor.selector)
      range = scope
        ? (findRange(scope, raw) ??
          (raw.includes('\n') ? findRange(scope, raw.replace(/\n/g, '')) : null))
        : null
    }
    remember(anchor.textId, scope, range, range?.toString() ?? raw)
  }
  if (!range || !scope) return null
  if (!measure) return { anchor, scope }
  const bounds = geometry(range)
  if (!bounds) onMissingGeometry?.(scope)
  return bounds ? { anchor: { ...anchor, ...bounds }, scope } : null
}
