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
const revisions = new WeakMap<Element, number>()
const MAX_TEXT_NODES = 4096
let selectorRevision = 0

function invalidateScope(element: Element) {
  const revision = revisions.get(element)
  if (revision !== undefined) revisions.set(element, revision + 1)
}

/** A range miss is stable until its container's text changes. Layout and scroll
 * can move visible rectangles without changing the text or requiring a tree walk. */
export function invalidateTextLocations(records: MutationRecord[]) {
  if (!live.size) return
  for (const record of records) {
    if (record.type === 'attributes') {
      if (['class', 'id', 'name', 'data-testid', 'aria-label'].includes(record.attributeName ?? ''))
        selectorRevision++
      if (record.attributeName !== 'hidden') continue
    }
    if (record.type === 'childList') {
      selectorRevision++
      // A previously missing selection may have been restored while detached.
      for (const node of record.addedNodes) if (node instanceof Element) invalidateScope(node)
    }
    let parent = record.target instanceof Element ? record.target : record.target.parentElement
    while (parent) {
      invalidateScope(parent)
      parent = parent.parentElement
    }
  }
}

function remember(id: string, scope: Element | null, range: Range | null, raw: string) {
  if (scope && !revisions.has(scope)) revisions.set(scope, 0)
  const revision = scope ? revisions.get(scope)! : selectorRevision
  live.set(id, { scope, revision, range, endpoints: range && new StaticRange(range), raw })
}

export function releaseUnusedRanges(used: Set<string>) {
  for (const id of live.keys()) if (!used.has(id)) live.delete(id)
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

// Range.toString() would materialize arbitrarily large edits between two saved endpoints.
function matchesText(range: Range, expected: string) {
  if (range.collapsed) return false
  const { startContainer, startOffset, endContainer, endOffset } = range
  if (startContainer === endContainer && startContainer instanceof Text) {
    return (
      endOffset - startOffset === expected.length &&
      startContainer.substringData(startOffset, expected.length) === expected
    )
  }
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT)
  walker.currentNode = startContainer
  let node = startContainer instanceof Text ? startContainer : (walker.nextNode() as Text | null)
  let offset = 0
  let visited = 0
  for (; node; node = walker.nextNode() as Text | null) {
    if (++visited > MAX_TEXT_NODES) return false
    if (!range.intersectsNode(node)) {
      if (range.comparePoint(node, 0) > 0) break
      continue
    }
    const start = node === startContainer ? startOffset : 0
    const end = node === endContainer ? endOffset : node.length
    const length = end - start
    if (
      offset + length > expected.length ||
      !expected.startsWith(node.substringData(start, length), offset)
    )
      return false
    offset += length
    if (node === endContainer) break
  }
  return offset === expected.length
}

function findRange(element: Element, selected: string) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  let length = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.parentElement?.closest('script,style,input,textarea,[hidden]')) continue
    nodes.push(node)
    length += node.length
    if (length > 250000 || nodes.length > MAX_TEXT_NODES) return null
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
      return matchesText(range, selected) ? range : null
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

export function resolveTextAnchor(anchor: TextAnchor, measure = true) {
  const cached = live.get(anchor.textId)
  if (cached && !cached.scope && cached.revision === selectorRevision) return null
  let range = cached?.range
  if (
    !cached?.scope?.isConnected ||
    range?.collapsed ||
    revisions.get(cached.scope) !== cached.revision
  ) {
    let raw = cached?.raw ?? anchor.selectedText
    let scope = cached?.scope
    // A move collapses the live range. Detached edits may have escaped observation,
    // so check both endpoints before restoring and verify the text below.
    if (scope?.isConnected && range?.collapsed && cached?.endpoints) {
      const { startContainer, startOffset, endContainer, endOffset } = cached.endpoints
      if (
        validEndpoint(scope, startContainer, startOffset) &&
        validEndpoint(scope, endContainer, endOffset)
      ) {
        range.setStart(startContainer, startOffset)
        range.setEnd(endContainer, endOffset)
      }
    }
    const rangeDisconnected = Boolean(
      range && (!range.startContainer.isConnected || !range.endContainer.isConnected)
    )
    if (!scope?.isConnected || !range || rangeDisconnected || !matchesText(range, raw)) {
      if (!scope?.isConnected) scope = queryAnchorSelector(anchor.selector)
      range = scope ? findRange(scope, raw) : null
      if (scope && !range && raw.includes('\n')) {
        const flat = raw.replace(/\n/g, '')
        range = findRange(scope, flat)
        if (range) raw = flat
      }
    }
    remember(anchor.textId, scope, range, raw)
  }
  if (!range) return null
  if (!measure) return anchor
  const bounds = geometry(range)
  return bounds ? { ...anchor, ...bounds } : null
}
