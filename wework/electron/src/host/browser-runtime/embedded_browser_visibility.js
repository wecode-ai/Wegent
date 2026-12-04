// Read DOM properties through their native interfaces. Form controls can have
// names that shadow properties of their containing HTMLFormElement, and adopted
// nodes can retain prototypes from a different window.
function nativeDomGetter(prototype, name) {
  const getter = Object.getOwnPropertyDescriptor(prototype, name).get
  return node => (node == null ? null : getter.call(node))
}

const domNodeType = nativeDomGetter(window.Node.prototype, 'nodeType')
const domParentNode = nativeDomGetter(window.Node.prototype, 'parentNode')
const domParentElement = nativeDomGetter(window.Node.prototype, 'parentElement')
const domOwnerDocument = nativeDomGetter(window.Node.prototype, 'ownerDocument')
const domFirstChild = nativeDomGetter(window.Node.prototype, 'firstChild')
const domChildNodes = nativeDomGetter(window.Node.prototype, 'childNodes')
const domTextContent = nativeDomGetter(window.Node.prototype, 'textContent')
const domTag = nativeDomGetter(window.Element.prototype, 'tagName')
const domElementSlot = nativeDomGetter(window.Element.prototype, 'assignedSlot')
const domTextSlot = nativeDomGetter(window.Text.prototype, 'assignedSlot')
const domChildren = nativeDomGetter(window.Element.prototype, 'children')
const domChildElementCount = nativeDomGetter(window.Element.prototype, 'childElementCount')
const domShadowRoot = nativeDomGetter(window.Element.prototype, 'shadowRoot')
const domHtmlInnerText = nativeDomGetter(window.HTMLElement.prototype, 'innerText')
const visibilityShadowHostGetter = nativeDomGetter(window.ShadowRoot.prototype, 'host')
const nativeHasAttribute = window.Element.prototype.hasAttribute
const nativeGetAttribute = window.Element.prototype.getAttribute
const nativeBoundingRect = window.Element.prototype.getBoundingClientRect

function domTagName(element) {
  return domTag(element)?.toLowerCase() || ''
}

function domAssignedSlot(node) {
  const type = domNodeType(node)
  return type === 1 ? domElementSlot(node) : type === 3 ? domTextSlot(node) : null
}

function domHasAttribute(element, name) {
  return nativeHasAttribute.call(element, name)
}

function domAttribute(element, name) {
  return element == null ? null : nativeGetAttribute.call(element, name)
}

function domRect(element) {
  return nativeBoundingRect.call(element)
}

function domInnerText(element) {
  return element && 'innerText' in element ? domHtmlInnerText(element) : ''
}

function createAncestorVisibilityCache(blockers = new Map()) {
  return {
    blockers,
    hasBlockers: false,
    topLayerBlockers: new Map(),
    topLayers: new Map(),
    roots: new Map(),
    topLayerSubtrees: new Map(),
  }
}

function elementVisibilityBlocker(element, rect, style, cache = createAncestorVisibilityCache()) {
  const computed = style ?? visibilityStyle(element)
  const blocker = findSubtreeVisibilityBlocker(element, cache, computed)
  if (blocker) {
    if (!blocker.element) return blocker.reason
    const target =
      blocker.element === element ? 'element' : `ancestor <${domTagName(blocker.element)}>`
    return `${target} has ${blocker.reason}`
  }
  if (!(rect.width > 0 && rect.height > 0)) return 'element has no layout bounds'
  if (computed.visibility === 'hidden' || computed.visibility === 'collapse') {
    return 'element has hidden visibility'
  }
  return null
}

function cachedSubtreeVisibilityBlocker(element, cache) {
  if (!cache.hasBlockers) return null
  const known = cache.blockers.get(element)
  if (known !== undefined) return known
  const inherited = cache.blockers.get(visibilityParent(element))
  if (inherited?.reason === 'near-zero opacity' && isTopLayerElement(element, cache)) {
    return null
  }
  return inherited || null
}

function findSubtreeVisibilityBlocker(
  element,
  cache,
  style,
  reasonFor = subtreeVisibilityReason,
  ignoreOpacityIn = null,
  chain
) {
  if (!element) return null
  const blockers = ignoreOpacityIn ? cache.topLayerBlockers : cache.blockers
  if (!ignoreOpacityIn || domOwnerDocument(element) === ignoreOpacityIn) {
    const existing = blockers.get(element)
    if (existing !== undefined) return existing
  }
  chain ??= new Set()
  const visited = []
  let blocker = null
  for (let ancestor = element; ancestor; ancestor = visibilityParent(ancestor)) {
    if (ignoreOpacityIn && domOwnerDocument(ancestor) !== ignoreOpacityIn) {
      // A top-layer element cannot escape the containing frame.
      blocker = findSubtreeVisibilityBlocker(ancestor, cache, undefined, reasonFor, null, chain)
      break
    }
    if (chain.has(ancestor)) {
      blocker = { element: null, reason: 'ancestor visibility chain contains a cycle' }
      break
    }
    const cached = blockers.get(ancestor)
    if (cached !== undefined) {
      blocker = cached
      break
    }
    chain.add(ancestor)
    visited.push(ancestor)
    const reason = reasonFor(ancestor, ancestor === element ? style : undefined, !!ignoreOpacityIn)
    if (reason) {
      blocker = { element: ancestor, reason }
      break
    }
    if (
      !ignoreOpacityIn &&
      reasonFor === subtreeVisibilityReason &&
      isTopLayerElement(ancestor, cache)
    ) {
      blocker = findSubtreeVisibilityBlocker(
        visibilityParent(ancestor),
        cache,
        undefined,
        reasonFor,
        domOwnerDocument(ancestor),
        chain
      )
      break
    }
  }
  for (const ancestor of visited) blockers.set(ancestor, blocker)
  if (!ignoreOpacityIn && blocker) cache.hasBlockers = true
  return blocker
}

function rememberVisibilityBlocker(element, cache, blocker) {
  cache.blockers.set(element, blocker)
  if (blocker) cache.hasBlockers = true
}

function subtreeVisibilityReason(element, style, ignoreOpacity = false) {
  if (domHasAttribute(element, 'hidden')) return 'a hidden attribute'
  const computed = style ?? visibilityStyle(element)
  if (computed.display === 'none') return 'display:none'
  const tag = domTagName(element)
  if (tag === 'iframe' || tag === 'frame') {
    if (computed.visibility === 'hidden' || computed.visibility === 'collapse') {
      return 'hidden visibility'
    }
    const rect = domRect(element)
    const metrics = frameContentMetrics(element, rect, computed)
    if (!(rect.width > 0 && rect.height > 0 && metrics.width > 0 && metrics.height > 0)) {
      return 'no layout bounds'
    }
  }
  // display:contents has no rendered box, so its opacity does not suppress
  // descendant boxes. The top layer also escapes same-document ancestor opacity.
  if (
    !ignoreOpacity &&
    computed.display !== 'contents' &&
    Number(computed.opacity || '1') <= 0.01
  ) {
    return 'near-zero opacity'
  }
  return null
}

function visibilityStyle(element, pseudo) {
  const view = domOwnerDocument(element).defaultView || window
  return view.getComputedStyle(element, pseudo)
}

function frameContentMetrics(frame, rect, style = visibilityStyle(frame)) {
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0
  const paddingRight = Number.parseFloat(style.paddingRight) || 0
  const paddingTop = Number.parseFloat(style.paddingTop) || 0
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0
  const layoutWidth = Number(frame.offsetWidth) || rect.width
  const layoutHeight = Number(frame.offsetHeight) || rect.height
  return {
    scaleX: layoutWidth > 0 && rect.width > 0 ? rect.width / layoutWidth : 1,
    scaleY: layoutHeight > 0 && rect.height > 0 ? rect.height / layoutHeight : 1,
    left: frame.clientLeft + paddingLeft,
    top: frame.clientTop + paddingTop,
    width: Math.max(0, frame.clientWidth - paddingLeft - paddingRight),
    height: Math.max(0, frame.clientHeight - paddingTop - paddingBottom),
  }
}

function visibilityParent(element) {
  const slot = domAssignedSlot(element)
  if (isVisibilityElement(slot)) return slot
  const parent = domParentElement(element)
  if (isVisibilityElement(parent)) return parent
  const host = visibilityShadowHost(domParentNode(element))
  if (isVisibilityElement(host)) return host
  try {
    const frame = domOwnerDocument(element)?.defaultView?.frameElement
    return isVisibilityElement(frame) ? frame : null
  } catch {
    return null
  }
}

function isVisibilityElement(node) {
  if (!node) return false
  try {
    return domNodeType(node) === 1
  } catch {
    return false
  }
}

function visibilityShadowHost(root) {
  if (!root) return null
  try {
    return domNodeType(root) === 11 ? visibilityShadowHostGetter(root) : null
  } catch {
    return null
  }
}

function visibilityTreeRoot(element, cache) {
  const visited = new Set()
  let root = element
  while (!cache.roots.has(root) && !visited.has(root)) {
    visited.add(root)
    const parent = domParentNode(root)
    if (!parent) break
    root = parent
  }
  root = cache.roots.get(root) || root
  for (const node of visited) cache.roots.set(node, root)
  return root
}

function isTopLayerElement(element, cache) {
  const tag = domTagName(element)
  const document = domOwnerDocument(element)
  if (
    !(tag === 'dialog' && domHasAttribute(element, 'open')) &&
    !domHasAttribute(element, 'popover') &&
    !document.fullscreenElement
  ) {
    return false
  }
  const root = visibilityTreeRoot(element, cache)
  let elements = cache.topLayers.get(root)
  if (!elements) {
    // querySelectorAll is supported by the read-only V8 guard. Element.matches
    // and getRootNode are not.
    elements = new Set()
    const matches = root.querySelectorAll?.(':modal, :popover-open') || []
    for (let index = 0; index < matches.length; index++) elements.add(matches[index])
    const fullscreen = root.fullscreenElement
    if (fullscreen && !domShadowRoot(fullscreen)?.fullscreenElement) elements.add(fullscreen)
    cache.topLayers.set(root, elements)
  }
  return elements.has(element)
}

function canPruneVisibilitySubtree(element, cache, blocker = cache.blockers.get(element)) {
  return Boolean(
    blocker && (blocker.reason !== 'near-zero opacity' || !subtreeContainsTopLayer(element, cache))
  )
}

function subtreeContainsTopLayer(element, cache) {
  if (cache.topLayerSubtrees.has(element)) return cache.topLayerSubtrees.get(element)
  // Opacity can hide ordinary descendants while an active top-layer descendant
  // is painted independently. Search light and open shadow DOM once per branch,
  // without style/layout reads or traversing embedded documents.
  const pending = [{ element, parent: null, contains: false }]
  const visited = []
  while (pending.length) {
    const entry = pending.pop()
    const known = cache.topLayerSubtrees.get(entry.element)
    if (known !== undefined) {
      if (known && entry.parent) entry.parent.contains = true
      continue
    }
    entry.contains = isTopLayerElement(entry.element, cache)
    visited.push(entry)
    for (const children of [domChildren(entry.element), domShadowRoot(entry.element)?.children]) {
      if (!children) continue
      for (let index = 0; index < children.length; index++) {
        pending.push({ element: children[index], parent: entry, contains: false })
      }
    }
  }
  for (let index = visited.length - 1; index >= 0; index--) {
    const entry = visited[index]
    cache.topLayerSubtrees.set(entry.element, entry.contains)
    if (entry.contains && entry.parent) entry.parent.contains = true
  }
  return cache.topLayerSubtrees.get(element)
}

function firstVisibleElement(elements, ancestorCache) {
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index]
    if (cachedSubtreeVisibilityBlocker(element, ancestorCache)) continue
    if (!elementVisibilityBlocker(element, domRect(element), null, ancestorCache)) return element
  }
  return null
}

const MAX_SETTLE_ANIMATION_DELAY_MS = 2000
const MAX_SETTLE_ANIMATION_FRAMES = 32
const STALLED_TIMELINE_LAG_MS = 100
const STALLED_ZERO_TIMELINE_MS = 32

function isStalledAnimation(animation, perfNow) {
  if (animation.pending && animation.startTime === null) return true
  const timelineNow = animation.timeline ? Number(animation.timeline.currentTime) : NaN
  if (!Number.isFinite(timelineNow) || !Number.isFinite(perfNow)) return false
  return (
    perfNow - timelineNow >= STALLED_TIMELINE_LAG_MS ||
    (timelineNow === 0 && perfNow >= STALLED_ZERO_TIMELINE_MS)
  )
}

// Hidden background webviews (visibility: hidden) do not tick compositor frames,
// leaving newly mounted finite CSS transitions/animations (such as opacity 0 -> 1
// fade-ins) stuck either pending at startTime === null or on a frozen DocumentTimeline
// (currentTime lagging behind performance.now()). Finish only stalled finite ones.
function settlePendingFiniteAnimations(rootDoc = document) {
  const queue = [rootDoc]
  const seen = new Set()
  while (queue.length && seen.size < MAX_SETTLE_ANIMATION_FRAMES) {
    const doc = queue.shift()
    if (!doc || seen.has(doc)) continue
    seen.add(doc)
    if (typeof doc.getAnimations === 'function') {
      const perfNow = Number(doc.defaultView?.performance?.now?.() ?? performance.now())
      let animations = []
      try {
        animations = doc.getAnimations()
      } catch {
        animations = []
      }
      for (let index = 0; index < animations.length; index++) {
        const animation = animations[index]
        if (
          !animation ||
          animation.playState !== 'running' ||
          !isStalledAnimation(animation, perfNow) ||
          typeof animation.finish !== 'function'
        ) {
          continue
        }
        const timing = animation.effect?.getTiming?.()
        const iterations = timing ? Number(timing.iterations) : NaN
        const duration = timing ? Number(timing.duration) : NaN
        const delay = timing ? Number(timing.delay || 0) : 0
        if (
          !Number.isFinite(iterations) ||
          iterations <= 0 ||
          !Number.isFinite(duration) ||
          !Number.isFinite(delay) ||
          delay > MAX_SETTLE_ANIMATION_DELAY_MS
        ) {
          continue
        }
        try {
          animation.finish()
        } catch {
          // Ignore animations that cannot be finished synchronously.
        }
      }
    }
    try {
      const frames = doc.querySelectorAll?.('iframe, frame') || []
      for (let index = 0; index < frames.length; index++) {
        try {
          if (frames[index]?.contentDocument) queue.push(frames[index].contentDocument)
        } catch {
          // Skip cross-origin frames.
        }
      }
    } catch {
      // Skip frame lookup errors.
    }
  }
}
