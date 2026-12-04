;(() => {
  __WEWORK_VISIBILITY_HELPER__
  const rawOptions = __WEWORK_INSPECT_OPTIONS__
  const now = Date.now()
  const warnings = []
  const frames = []
  const nodes = []
  let ancestorCache = createAncestorVisibilityCache()
  const defaults = {
    mode: 'compact',
    interactiveOnly: false,
    includeTextBlocks: true,
    includeHidden: false,
    maxNodes: 800,
    maxTextChars: 12000,
    maxNameChars: 120,
    maxValueChars: 120,
    viewportMargin: 600,
  }
  const options = { ...defaults, ...(rawOptions || {}) }
  options.maxNodes = clampNumber(options.maxNodes, 1, 2000, defaults.maxNodes)
  options.maxTextChars = clampNumber(options.maxTextChars, 0, 50000, defaults.maxTextChars)
  options.maxNameChars = clampNumber(options.maxNameChars, 20, 500, defaults.maxNameChars)
  options.maxValueChars = clampNumber(options.maxValueChars, 0, 500, defaults.maxValueChars)
  options.viewportMargin = clampNumber(options.viewportMargin, 0, 3000, defaults.viewportMargin)
  settlePendingFiniteAnimations(document)

  const SKIP_SUBTREE_TAGS = new Set([
    'script',
    'style',
    'template',
    'noscript',
    'head',
    'meta',
    'link',
    'title',
    'defs',
    'lineargradient',
    'radialgradient',
    'clippath',
    'mask',
    'filter',
    'pattern',
    'metadata',
    'desc',
    'symbol',
  ])
  const INCLUDED_STRUCTURAL_ROLES = new Set([
    'heading',
    'banner',
    'navigation',
    'main',
    'contentinfo',
    'form',
    'table',
    'list',
    'listitem',
    'status',
    'alert',
    'log',
    'text',
    'iframe',
    'fileUpload',
  ])

  const agent = ensureAgent()
  cleanupRegistries(agent, now)
  const inspectId = `wk-inspect-${now}-${agent.inspectSequence++}`
  const documentToken = documentTokenFor(document)
  const registry = {
    inspectId,
    createdAt: now,
    pageUrl: location.href,
    documentToken,
    indexToRef: {},
    indexNodes: {},
    refs: {},
  }

  try {
    collectDocument(document, {
      frameId: 'main',
      parentFrameId: null,
      depth: 0,
      originX: 0,
      originY: 0,
      scaleX: 1,
      scaleY: 1,
      frameRect: null,
      frameElement: null,
    })
  } finally {
    // The ref resolver outlives this observation. Release traversal caches so
    // discarded DOM nodes are not retained by its enclosing context.
    ancestorCache = null
  }

  const sortedNodes = rankNodes(nodes).slice(0, options.maxNodes)
  const truncated = nodes.length > sortedNodes.length
  sortedNodes.forEach((node, index) => {
    node.index = index
    node.inspectId = inspectId
    registry.indexNodes[String(index)] = {
      index,
      frameId: node.frameId,
      role: node.role,
      name: node.name,
      actionable: node.actionable,
    }
    if (node.actionable && node.element) {
      const fingerprint = fingerprintFor(node, node.element)
      node.ref = `wk-mvp:${inspectId}:${node.frameId}:${index}:${hashText(JSON.stringify(fingerprint))}`
      registry.indexToRef[index] = node.ref
      registry.refs[node.ref] = {
        ref: node.ref,
        index,
        frameId: node.frameId,
        element: node.element,
        fingerprint,
        actionable: true,
        role: node.role,
      }
    }
    delete node.element
    delete node.rank
  })

  agent.inspectRegistries.unshift(registry)
  agent.inspectRegistries = agent.inspectRegistries.slice(0, 3)
  agent.latestInspectId = inspectId

  if (truncated) {
    warnings.push(
      warning('inspect_truncated', `Inspect result was truncated to ${options.maxNodes} nodes.`)
    )
  }

  const textPreview =
    options.maxTextChars > 0 && options.includeTextPreview !== false
      ? redactText(document.body?.innerText || '').slice(0, options.maxTextChars)
      : ''
  const viewport = viewportInfo()
  if (viewport.visualViewport && viewport.visualViewport.scale !== 1) {
    warnings.push(
      warning(
        'visual_viewport_scaled',
        'visualViewport scale is not 1; coordinate precision is approximate.'
      )
    )
  }

  return {
    kind: 'browser.inspect',
    backend: 'wkwebview-js',
    bridgeTrust: 'page_world',
    schemaVersion: 1,
    inspectId,
    capturedAt: new Date(now).toISOString(),
    page: pageInfo(),
    viewport,
    frames,
    nodes: sortedNodes,
    textPreview,
    inspectText: buildInspectText(sortedNodes, viewport),
    stats: {
      nodeCount: sortedNodes.length,
      actionableNodeCount: sortedNodes.filter(node => node.actionable).length,
      frameCount: frames.length,
      registryRefCount: Object.keys(registry.refs).length,
      textPreviewChars: textPreview.length,
    },
    partial: warnings.length > 0,
    truncated,
    warnings,
  }

  function ensureAgent() {
    const current = window.__WEWORK_BROWSER_AGENT__ || {}
    current.inspectSequence = Number.isFinite(current.inspectSequence) ? current.inspectSequence : 1
    current.inspectRegistries = Array.isArray(current.inspectRegistries)
      ? current.inspectRegistries
      : []
    current.resolveInspectElement = resolveInspectElement
    current.resolveInspectTarget = resolveInspectTarget
    window.__WEWORK_BROWSER_AGENT__ = current
    if (!current.cleanupInstalled) {
      window.addEventListener('pagehide', () => {
        current.inspectRegistries = []
      })
      window.addEventListener('beforeunload', () => {
        current.inspectRegistries = []
      })
      current.cleanupInstalled = true
    }
    return current
  }

  function cleanupRegistries(current, timestamp) {
    current.inspectRegistries = (current.inspectRegistries || []).filter(registry => {
      return timestamp - Number(registry.createdAt || 0) <= 120000
    })
  }

  function collectDocument(doc, context) {
    frames.push({
      frameId: context.frameId,
      parentFrameId: context.parentFrameId,
      url: safeRead(() => doc.location.href, ''),
      title: safeRead(() => doc.title, ''),
      accessible: true,
      rect: context.frameRect || null,
      scaleX: round(context.scaleX),
      scaleY: round(context.scaleY),
    })
    const root = doc.documentElement || doc.body
    if (!root) return
    walkElement(root, doc, context)
  }

  function walkElement(element, doc, context) {
    if (nodes.length >= options.maxNodes * 2) return
    const tagName = domTagName(element)
    if (!tagName || SKIP_SUBTREE_TAGS.has(tagName)) return
    if (!options.includeHidden && domHasAttribute(element, 'hidden')) return
    const cached = options.includeHidden
      ? null
      : cachedSubtreeVisibilityBlocker(element, ancestorCache)
    if (cached) {
      rememberVisibilityBlocker(element, ancestorCache, cached)
    } else {
      const node = inspectElement(element, doc, context, tagName)
      if (node && shouldIncludeNode(node)) nodes.push(node)
    }
    if (pruneInvisibleSubtree(element)) return

    const shadow = domShadowRoot(element)
    if (shadow) {
      for (const child of Array.from(shadow.children)) {
        walkElement(child, doc, context)
        if (pruneInvisibleSubtree(element)) return
      }
    }

    if (options.includeHidden || !ancestorCache.blockers.get(element)) {
      if (tagName === 'iframe' || tagName === 'frame') collectFrame(element, context)
      if (options.includeTextBlocks && !isFormControl(element)) {
        collectDirectText(element, doc, context, tagName)
      }
    }

    for (const child of Array.from(domChildren(element))) {
      if (pruneInvisibleSubtree(element)) return
      walkElement(child, doc, context)
    }
  }

  function pruneInvisibleSubtree(element) {
    return !options.includeHidden && canPruneVisibilitySubtree(element, ancestorCache)
  }

  function collectFrame(iframe, context) {
    const rect = rectFor(iframe, context)
    const blocker = elementVisibilityBlocker(iframe, rect, null, ancestorCache)
    if (!options.includeHidden && blocker) return
    const frameId = `frame-${frames.length}`
    try {
      const childDoc = iframe.contentDocument
      if (!childDoc) throw new Error('frame document unavailable')
      const localRect = domRect(iframe)
      const frameMetrics = frameContentMetrics(iframe, localRect)
      if (!isAxisAlignedTransform(iframe)) {
        warnings.push(
          warning(
            'frame_transform_approximate',
            'A frame uses a rotated or skewed transform; coordinates are approximate.',
            { frameId }
          )
        )
      }
      collectDocument(childDoc, {
        frameId,
        parentFrameId: context.frameId,
        depth: context.depth + 1,
        originX:
          context.originX +
          context.scaleX * (localRect.x + frameMetrics.left * frameMetrics.scaleX),
        originY:
          context.originY + context.scaleY * (localRect.y + frameMetrics.top * frameMetrics.scaleY),
        scaleX: context.scaleX * frameMetrics.scaleX,
        scaleY: context.scaleY * frameMetrics.scaleY,
        frameRect: rect,
        frameElement: iframe,
      })
    } catch (error) {
      frames.push({
        frameId,
        parentFrameId: context.frameId,
        url: safeRead(() => iframe.src, ''),
        title: safeRead(() => iframe.title, ''),
        accessible: false,
        reason: 'cross_origin_or_unavailable',
      })
      warnings.push(
        warning('cross_origin_frame_unavailable', 'An iframe could not be inspected.', { frameId })
      )
      nodes.push({
        rank: 60,
        index: -1,
        inspectId,
        frameId: context.frameId,
        role: 'iframe',
        name: trimText(
          iframe.title || domAttribute(iframe, 'aria-label') || iframe.src || 'iframe',
          options.maxNameChars
        ),
        tagName: 'iframe',
        states: [],
        rect,
        visible: !blocker,
        inViewport: intersectsViewport(rect, 0),
        actionable: false,
        warnings: [warning('cross_origin_frame_unavailable', 'Frame contents are unavailable.')],
        element: iframe,
      })
    }
  }

  function inspectElement(element, doc, context, tagName = domTagName(element)) {
    if (!tagName || SKIP_SUBTREE_TAGS.has(tagName)) {
      return null
    }
    const role = inferRole(element)
    const actionableRole = isActionableRole(role, element)
    if (!actionableRole && (options.interactiveOnly || !INCLUDED_STRUCTURAL_ROLES.has(role))) {
      return null
    }
    const rect = rectFor(element, context)
    const visibility = visibilityFor(element, rect, doc, actionableRole)
    if (!options.includeHidden && !visibility.visible) {
      return null
    }
    const states = statesFor(element, doc)
    const name = accessibleName(element, role, doc)
    const href = hrefFor(element)
    const value = valueFor(element)
    const inputType =
      tagName === 'input' ? (domAttribute(element, 'type') || 'text').toLowerCase() : undefined
    const upload = uploadInfoFor(element, inputType)
    const disabled = states.includes('disabled')
    const readonly = states.includes('readonly')
    const nodeWarnings = [...visibility.warnings]
    if (upload) {
      nodeWarnings.push(
        warning(
          'file_upload_requires_user_selection',
          'File upload controls require the user to choose local files.'
        )
      )
    }
    const actionable =
      actionableRole &&
      !upload &&
      visibility.visible &&
      visibility.inViewport &&
      visibility.receivesPointerEvents &&
      !visibility.occluded &&
      !disabled &&
      !(readonly && ['textbox', 'combobox'].includes(role))

    return {
      rank: rankFor(
        role,
        visibility,
        actionable,
        doc.activeElement === element,
        disabled || readonly
      ),
      index: -1,
      inspectId,
      frameId: context.frameId,
      role,
      name: trimText(name, options.maxNameChars),
      text: textFor(element, role),
      value,
      placeholder:
        trimText(domAttribute(element, 'placeholder') || '', options.maxNameChars) || undefined,
      href,
      tagName,
      inputType,
      upload,
      states,
      rect,
      visible: visibility.visible,
      inViewport: visibility.inViewport,
      actionable,
      visibility,
      warnings: nodeWarnings,
      element,
    }
  }

  function collectDirectText(element, doc, context, tagName = domTagName(element)) {
    if (nodes.length >= options.maxNodes * 2) return
    if (['button', 'a', 'label', 'option'].includes(tagName)) return
    let text = ''
    for (const child of Array.from(domChildNodes(element))) {
      if (domNodeType(child) !== 3) continue
      const piece = normalizeWhitespace(domTextContent(child) || '')
      if (piece) text = text ? `${text} ${piece}` : piece
    }
    if (text.length < 2) return
    const rect = rectFor(element, context)
    const visibility = visibilityFor(element, rect, doc, false)
    if (!visibility.visible || !visibility.inViewport) return
    nodes.push({
      rank: 90,
      index: -1,
      inspectId,
      frameId: context.frameId,
      role: 'text',
      name: trimText(text, options.maxNameChars),
      text: trimText(text, options.maxNameChars),
      tagName,
      states: [],
      rect,
      visible: visibility.visible,
      inViewport: visibility.inViewport,
      actionable: false,
      visibility,
      warnings: visibility.warnings,
      element,
    })
  }

  function shouldIncludeNode(node) {
    if (options.interactiveOnly) return node.actionable
    if (node.actionable) return true
    if (!options.includeHidden && !node.visible) return false
    if (node.states?.includes('disabled') || node.states?.includes('readonly')) return true
    return INCLUDED_STRUCTURAL_ROLES.has(node.role)
  }

  function inferRole(element) {
    const explicit = domAttribute(element, 'role')
    if (explicit) return explicit.trim().split(/\s+/)[0]
    const tag = domTagName(element)
    const type = (domAttribute(element, 'type') || '').toLowerCase()
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'a' && (domHasAttribute(element, 'href') || domHasAttribute(element, 'xlink:href')))
      return 'link'
    if (tag === 'button') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return 'combobox'
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'file') return 'fileUpload'
      if (type === 'radio') return 'radio'
      if (['range'].includes(type)) return 'slider'
      if (['email', 'number', 'password', 'search', 'tel', 'text', 'url', ''].includes(type))
        return 'textbox'
      return 'textbox'
    }
    if (element.isContentEditable) return 'textbox'
    if (tag === 'nav') return 'navigation'
    if (tag === 'main') return 'main'
    if (tag === 'header') return 'banner'
    if (tag === 'footer') return 'contentinfo'
    if (tag === 'form') return 'form'
    if (tag === 'table') return 'table'
    if (tag === 'ul' || tag === 'ol') return 'list'
    if (tag === 'li') return 'listitem'
    if (tag === 'output') return 'status'
    if (tag === 'iframe') return 'iframe'
    if (element.onclick || element.tabIndex >= 0) return 'button'
    return 'generic'
  }

  function accessibleName(element, role, doc = domOwnerDocument(element)) {
    const labelledBy = domAttribute(element, 'aria-labelledby')
    if (labelledBy) {
      const label = labelledBy
        .split(/\s+/)
        .map(id => doc.getElementById(id)?.innerText || doc.getElementById(id)?.textContent || '')
        .join(' ')
      if (normalizeWhitespace(label)) return normalizeWhitespace(label)
    }
    for (const attr of ['aria-label', 'alt', 'title']) {
      const value = domAttribute(element, attr)
      if (normalizeWhitespace(value)) return normalizeWhitespace(value)
    }
    const tag = domTagName(element)
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const id = element.id
      if (id) {
        const label = doc.querySelector(`label[for="${cssEscape(id)}"]`)
        if (label && normalizeWhitespace(label.innerText || label.textContent)) {
          return normalizeWhitespace(label.innerText || label.textContent)
        }
      }
      const wrappingLabel = element.closest?.('label')
      if (
        wrappingLabel &&
        normalizeWhitespace(wrappingLabel.innerText || wrappingLabel.textContent)
      ) {
        return normalizeWhitespace(wrappingLabel.innerText || wrappingLabel.textContent)
      }
      if (normalizeWhitespace(domAttribute(element, 'placeholder'))) {
        return normalizeWhitespace(domAttribute(element, 'placeholder'))
      }
    }
    if (['button', 'link', 'heading', 'checkbox', 'radio', 'tab', 'menuitem'].includes(role)) {
      return normalizeWhitespace(domInnerText(element) || domTextContent(element) || '')
    }
    return normalizeWhitespace(domInnerText(element) || domTextContent(element) || '')
  }

  function statesFor(element, doc = domOwnerDocument(element)) {
    const states = []
    if (
      element.disabled ||
      domAttribute(element, 'aria-disabled') === 'true' ||
      element.closest?.('fieldset[disabled]')
    ) {
      states.push('disabled')
    }
    if (element.readOnly || domAttribute(element, 'aria-readonly') === 'true') {
      states.push('readonly')
    }
    if (element.checked) states.push('checked')
    if (element.selected) states.push('selected')
    if (element.open) states.push('open')
    for (const [attr, state] of [
      ['aria-expanded', 'expanded'],
      ['aria-pressed', 'pressed'],
      ['aria-selected', 'selected'],
      ['aria-checked', 'checked'],
    ]) {
      const value = domAttribute(element, attr)
      if (value === 'true') states.push(state)
      if (value === 'false' && attr === 'aria-expanded') states.push('collapsed')
    }
    if (doc.activeElement === element) states.push('focused')
    if (domHasAttribute(element, 'hidden') || domAttribute(element, 'aria-hidden') === 'true')
      states.push('hidden')
    return Array.from(new Set(states))
  }

  function rectFor(element, context) {
    const rect = domRect(element)
    return {
      x: round(context.originX + context.scaleX * rect.x),
      y: round(context.originY + context.scaleY * rect.y),
      width: round(rect.width * context.scaleX),
      height: round(rect.height * context.scaleY),
    }
  }

  function viewportRectFor(element) {
    const localRect = domRect(element)
    let originX = 0
    let originY = 0
    let scaleX = 1
    let scaleY = 1
    let doc = domOwnerDocument(element)
    for (let depth = 0; depth < 20; depth++) {
      const frame = safeFrameElement(doc.defaultView)
      if (!frame) break
      const frameRect = domRect(frame)
      const metrics = frameContentMetrics(frame, frameRect)
      originX += scaleX * (frameRect.x + metrics.left * metrics.scaleX)
      originY += scaleY * (frameRect.y + metrics.top * metrics.scaleY)
      scaleX *= metrics.scaleX
      scaleY *= metrics.scaleY
      doc = domOwnerDocument(frame)
    }
    return {
      x: round(originX + scaleX * localRect.x),
      y: round(originY + scaleY * localRect.y),
      width: round(localRect.width * scaleX),
      height: round(localRect.height * scaleY),
    }
  }

  function safeFrameElement(view) {
    try {
      return view?.frameElement || null
    } catch {
      return null
    }
  }

  function isAxisAlignedTransform(element) {
    const view = domOwnerDocument(element)?.defaultView
    const transform = view?.getComputedStyle(element).transform
    if (!transform || transform === 'none') return true
    const values = transform.match(/matrix(3d)?\(([^)]+)\)/i)
    if (!values) return true
    const parts = values[2].split(',').map(value => Number(value.trim()))
    if (!values[1]) return Math.abs(parts[1] || 0) < 0.001 && Math.abs(parts[2] || 0) < 0.001
    return [1, 2, 3, 4, 7, 8, 11, 12, 13, 14].every(index => {
      return Math.abs(parts[index] || 0) < 0.001
    })
  }

  function visibilityFor(element, rect, doc, requireHitTest = true) {
    const hasBox = rect.width > 0 && rect.height > 0
    if (!hasBox || domHasAttribute(element, 'hidden')) {
      // A zero-sized descendant can reveal a display:none ancestor, allowing
      // the remainder of that genuinely hidden branch to be pruned.
      if (!hasBox) elementVisibilityBlocker(element, rect, null, ancestorCache)
      return {
        visible: false,
        inViewport: false,
        clipped: false,
        occluded: false,
        receivesPointerEvents: false,
        rect,
        visibleRatio: 0,
        hitTest: { sampleCount: 0, hitCount: 0, centerHit: false },
        warnings: [],
      }
    }
    const inViewportMargin = intersectsViewport(rect, options.viewportMargin)
    if (!inViewportMargin && !options.includeHidden) {
      return {
        visible: false,
        inViewport: false,
        clipped: false,
        occluded: false,
        receivesPointerEvents: true,
        rect,
        visibleRatio: 0,
        hitTest: { sampleCount: 0, hitCount: 0, centerHit: false },
        warnings: [],
      }
    }
    const style = doc.defaultView.getComputedStyle(element)
    const blocker = elementVisibilityBlocker(element, rect, style, ancestorCache)
    const inViewport = intersectsViewport(rect, 0)
    const visible = !blocker && inViewportMargin
    const visibleRatio = visibleAreaRatio(rect)
    const receivesPointerEvents = style.pointerEvents !== 'none'
    const hitTest =
      requireHitTest && visible && inViewport && receivesPointerEvents
        ? hitTestFor(element, rect, doc, inViewport)
        : { sampleCount: 0, hitCount: 0, centerHit: false }
    const occluded =
      requireHitTest && visible && inViewport && hitTest.sampleCount > 0 && hitTest.hitCount === 0
    const visibilityWarnings = []
    if (requireHitTest && visible && inViewport && !hitTest.centerHit && hitTest.hitCount > 0) {
      visibilityWarnings.push(
        warning(
          'center_point_occluded',
          'The center point is covered but another sampled point reaches the element.'
        )
      )
    }
    if (
      requireHitTest &&
      visible &&
      inViewport &&
      receivesPointerEvents &&
      hitTest.sampleCount === 0
    ) {
      visibilityWarnings.push(
        warning('hit_test_unavailable', 'DOM hit testing could not sample this element.')
      )
    }
    return {
      visible,
      inViewport,
      clipped: visibleRatio > 0 && visibleRatio < 0.5,
      occluded,
      receivesPointerEvents,
      rect,
      visibleRatio: round(visibleRatio),
      hitTest,
      warnings: visibilityWarnings,
    }
  }

  function hitTestFor(element, rect, doc, inViewport) {
    if (rect.width <= 0 || rect.height <= 0 || !inViewport) {
      return { sampleCount: 0, hitCount: 0, centerHit: false }
    }
    const localRect = domRect(element)
    const view = doc.defaultView || window
    const padding = Math.min(4, localRect.width / 4, localRect.height / 4)
    const samples = [
      [localRect.x + localRect.width / 2, localRect.y + localRect.height / 2, true],
      [localRect.x + padding, localRect.y + padding, false],
      [localRect.x + localRect.width - padding, localRect.y + padding, false],
      [localRect.x + padding, localRect.y + localRect.height - padding, false],
      [localRect.x + localRect.width - padding, localRect.y + localRect.height - padding, false],
    ].filter(([x, y]) => x >= 0 && y >= 0 && x <= view.innerWidth && y <= view.innerHeight)
    let hitCount = 0
    let centerHit = false
    let topElementSummary
    let checked = 0
    for (const [x, y, center] of samples) {
      checked++
      const hit = deepestElementFromPoint(doc, x, y)
      if (!topElementSummary && hit) topElementSummary = summarizeElement(hit)
      if (isHitAccepted(element, hit) && ancestorFramesAccept(element, x, y)) {
        hitCount++
        if (center) {
          centerHit = true
          // The center point is reachable, so corner sampling cannot change
          // occlusion or center-occlusion warnings.
          return {
            sampleCount: checked,
            hitCount,
            centerHit,
            topElementSummary,
          }
        }
      }
    }
    return {
      sampleCount: checked,
      hitCount,
      centerHit,
      topElementSummary,
    }
  }

  function ancestorFramesAccept(element, localX, localY) {
    let doc = domOwnerDocument(element)
    let x = localX
    let y = localY
    for (let depth = 0; depth < 20; depth++) {
      const frame = safeFrameElement(doc.defaultView)
      if (!frame) return true
      const frameRect = domRect(frame)
      const metrics = frameContentMetrics(frame, frameRect)
      x = frameRect.x + metrics.scaleX * (metrics.left + x)
      y = frameRect.y + metrics.scaleY * (metrics.top + y)
      const parentDoc = domOwnerDocument(frame)
      const hit = deepestElementFromPoint(parentDoc, x, y)
      if (!isHitAccepted(frame, hit)) return false
      doc = parentDoc
    }
    return false
  }

  function deepestElementFromPoint(doc, x, y) {
    let element = doc.elementFromPoint(x, y)
    let shadow
    while ((shadow = domShadowRoot(element))) {
      const nested = shadow.elementFromPoint(x, y)
      if (!nested || nested === element) break
      element = nested
    }
    return element
  }

  function isHitAccepted(element, hit) {
    if (!hit) return false
    if (hit === element || element.contains(hit)) return true
    if (domTagName(hit) === 'label' && hit.control === element) return true
    if (domTagName(element) === 'label' && element.contains(hit)) return true
    const root = hit.getRootNode?.()
    return Boolean(root?.host && (root.host === element || element.contains(root.host)))
  }

  function isActionableRole(role, element) {
    if (
      [
        'button',
        'link',
        'textbox',
        'searchbox',
        'spinbutton',
        'checkbox',
        'radio',
        'switch',
        'combobox',
        'slider',
        'menuitem',
        'menuitemcheckbox',
        'menuitemradio',
        'option',
        'tab',
        'treeitem',
      ].includes(role)
    ) {
      return true
    }
    return Boolean(element.onclick || element.isContentEditable || element.tabIndex >= 0)
  }

  function rankFor(role, visibility, actionable, focused, nonInteractiveControl = false) {
    if (focused) return 0
    if (actionable && visibility.inViewport) return 10
    if (nonInteractiveControl && visibility.inViewport) return 20
    if (['heading', 'main', 'navigation', 'banner', 'contentinfo', 'form'].includes(role)) return 30
    if (['status', 'alert', 'log'].includes(role)) return 50
    if (actionable) return 40
    if (['table', 'list', 'listitem'].includes(role)) return 70
    return 100
  }

  function rankNodes(values) {
    return values
      .map((node, order) => ({ ...node, order }))
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          a.frameId.localeCompare(b.frameId) ||
          a.rect.y - b.rect.y ||
          a.rect.x - b.rect.x ||
          a.order - b.order
      )
      .map(({ order, ...node }) => node)
  }

  function fingerprintFor(node, element) {
    return {
      tagName: node.tagName,
      role: node.role,
      inputType: node.inputType,
      accessibleName: hashText(node.name || ''),
      hrefSignature: hrefSignature(node.href),
      rectBucket: `${Math.round(node.rect.x / 20)}:${Math.round(node.rect.y / 20)}:${Math.round(node.rect.width / 20)}:${Math.round(node.rect.height / 20)}`,
      domPathHint: domPathHint(element),
    }
  }

  function resolveInspectElement(input) {
    const current = window.__WEWORK_BROWSER_AGENT__
    if (!current || !Array.isArray(current.inspectRegistries)) {
      return { ok: false, errorCode: 'stale_inspect', message: 'No inspect registry is available.' }
    }
    const registry = input.ref
      ? current.inspectRegistries.find(item => item.refs?.[input.ref])
      : input.inspectId
        ? current.inspectRegistries.find(item => item.inspectId === input.inspectId)
        : current.inspectRegistries[0]
    if (!registry) {
      return {
        ok: false,
        errorCode: 'stale_inspect',
        message: 'Inspect result is no longer available.',
      }
    }
    if (Date.now() - Number(registry.createdAt || 0) > 120000) {
      return { ok: false, errorCode: 'stale_inspect', message: 'Inspect result expired.' }
    }
    const ref =
      input.ref ||
      registry.indexToRef?.[String(input.index)] ||
      registry.indexToRef?.[Number(input.index)]
    const record = ref ? registry.refs?.[ref] : null
    if (!record) {
      const indexNode =
        input.index !== undefined && input.index !== null
          ? registry.indexNodes?.[String(input.index)]
          : null
      if (indexNode && !indexNode.actionable) {
        return {
          ok: false,
          errorCode: 'element_not_actionable',
          message: 'Inspect target is not actionable.',
        }
      }
      const staleRegistry =
        input.index !== undefined && input.index !== null
          ? current.inspectRegistries.find(item => {
              return item !== registry && item.indexNodes?.[String(input.index)]
            })
          : null
      if (staleRegistry) {
        return {
          ok: false,
          errorCode: 'stale_inspect',
          message: 'Inspect index belongs to an older inspect result.',
        }
      }
      return { ok: false, errorCode: 'element_not_found', message: 'Inspect target was not found.' }
    }
    if (!record.actionable) {
      return {
        ok: false,
        errorCode: 'element_not_actionable',
        message: 'Inspect target is not actionable.',
      }
    }
    const element = record.element
    if (!element || !element.isConnected) {
      return { ok: false, errorCode: 'stale_ref', message: 'Inspect target is detached.' }
    }
    const role = inferRole(element)
    const doc = domOwnerDocument(element)
    const name = trimText(accessibleName(element, role, doc), options.maxNameChars)
    const localRect = domRect(element)
    const rect = {
      x: round(localRect.x),
      y: round(localRect.y),
      width: round(localRect.width),
      height: round(localRect.height),
    }
    const fingerprint = fingerprintFor(
      {
        tagName: domTagName(element),
        role,
        inputType:
          domTagName(element) === 'input'
            ? (domAttribute(element, 'type') || 'text').toLowerCase()
            : undefined,
        name,
        href: hrefFor(element),
        rect,
      },
      element
    )
    if (
      fingerprint.tagName !== record.fingerprint.tagName ||
      fingerprint.role !== record.fingerprint.role ||
      fingerprint.inputType !== record.fingerprint.inputType ||
      fingerprint.accessibleName !== record.fingerprint.accessibleName ||
      fingerprint.hrefSignature !== record.fingerprint.hrefSignature
    ) {
      return { ok: false, errorCode: 'stale_ref', message: 'Inspect target fingerprint changed.' }
    }
    return {
      ok: true,
      ref: record.ref,
      inspectId: registry.inspectId,
      index: record.index,
      frameId: record.frameId,
      role,
      name,
      rect,
      viewportRect: viewportRectFor(element),
      visible: true,
      actionable: true,
      element,
      record,
    }
  }

  function resolveInspectTarget(input) {
    const result = resolveInspectElement(input)
    if (!result.ok) return result
    const { element, record, ...serializable } = result
    return serializable
  }

  function buildInspectText(values, viewport) {
    const lines = [
      `Page: ${trimText(document.title || '(untitled)', 200)}`,
      `URL: ${safeUrl(location.href)}`,
      `InspectId: ${inspectId}`,
      `Viewport: ${viewport.width}x${viewport.height} scroll=(${viewport.scrollX},${viewport.scrollY})`,
    ]
    for (const warningItem of warnings.slice(0, 10)) {
      lines.push(`Warning: ${warningItem.code} - ${warningItem.message}`)
    }
    for (const node of values) {
      const label = node.name || node.text || ''
      const stateText = node.states?.length ? ` states=${node.states.join(',')}` : ''
      const valueText = node.value ? ` value="${trimText(node.value, 120)}"` : ''
      const uploadText = node.upload
        ? ` upload=${node.upload.multiple ? 'multiple' : 'single'}${node.upload.accept ? ` accept="${trimText(node.upload.accept, 80)}"` : ''}${node.upload.fileCount ? ` files=${node.upload.fileCount}` : ''}`
        : ''
      const visibleText = node.visible ? '' : ' visible=false'
      const actionText = node.actionable ? '' : ' actionable=false'
      lines.push(
        `[${node.index}] ${node.role} "${trimText(label, 120)}"${stateText}${valueText}${uploadText}${visibleText}${actionText} rect=(${node.rect.x},${node.rect.y},${node.rect.width},${node.rect.height})`
      )
    }
    return lines.join('\n')
  }

  function pageInfo() {
    return {
      url: location.href,
      safeUrl: safeUrl(location.href),
      title: trimText(document.title || '', 200),
      readyState: document.readyState,
      language: document.documentElement?.lang || undefined,
      characterSet: document.characterSet || undefined,
    }
  }

  function viewportInfo() {
    const viewport = {
      width: Math.round(window.innerWidth),
      height: Math.round(window.innerHeight),
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      deviceScaleFactor: window.devicePixelRatio || 1,
    }
    if (window.visualViewport) {
      viewport.visualViewport = {
        offsetLeft: round(window.visualViewport.offsetLeft),
        offsetTop: round(window.visualViewport.offsetTop),
        width: round(window.visualViewport.width),
        height: round(window.visualViewport.height),
        scale: round(window.visualViewport.scale),
      }
    }
    return viewport
  }

  function textFor(element, role) {
    if (!['heading', 'text', 'button', 'link', 'listitem', 'status', 'alert', 'log'].includes(role))
      return undefined
    return (
      trimText(
        redactText(domInnerText(element) || domTextContent(element) || ''),
        options.maxNameChars
      ) || undefined
    )
  }

  function valueFor(element) {
    const tag = domTagName(element)
    if (!['input', 'textarea', 'select'].includes(tag)) return undefined
    const type = (domAttribute(element, 'type') || '').toLowerCase()
    if (['password', 'hidden'].includes(type)) return type === 'password' ? '[redacted]' : undefined
    if (type === 'file') {
      const files = Array.from(element.files || [])
        .map(file => file.name)
        .filter(Boolean)
      return files.length ? trimText(files.join(', '), options.maxValueChars) : undefined
    }
    return trimText(redactText(element.value || ''), options.maxValueChars) || undefined
  }

  function uploadInfoFor(element, inputType) {
    if (domTagName(element) !== 'input' || inputType !== 'file') return undefined
    const files = Array.from(element.files || [])
      .map(file => file.name)
      .filter(Boolean)
      .slice(0, 10)
    return {
      accept: trimText(domAttribute(element, 'accept') || '', 120) || undefined,
      multiple: Boolean(element.multiple),
      fileCount: element.files?.length || 0,
      fileNames: files,
      requiresUserSelection: true,
    }
  }

  function hrefFor(element) {
    if (domTagName(element) !== 'a') return undefined
    return element.href ? safeUrl(element.href) : undefined
  }

  function hrefSignature(href) {
    if (!href) return undefined
    try {
      const parsed = new URL(href, location.href)
      return `${parsed.origin}${parsed.pathname}`
    } catch {
      return undefined
    }
  }

  function safeUrl(value) {
    try {
      const parsed = new URL(value, location.href)
      const queryPairs = Array.from(parsed.searchParams.entries()).map(([key, paramValue]) =>
        paramValue ? `${encodeURIComponent(key)}=[redacted]` : `${encodeURIComponent(key)}=`
      )
      parsed.search = ''
      parsed.hash = ''
      return queryPairs.length ? `${parsed.href}?${queryPairs.join('&')}` : parsed.href
    } catch {
      return String(value || '').split('#')[0]
    }
  }

  function redactText(value) {
    return String(value || '')
      .replace(/([?&][^=\s]{1,80}=)[^\s&]+/g, '$1[redacted]')
      .replace(/\b\d{6}\b/g, '[redacted-code]')
  }

  function visibleAreaRatio(rect) {
    const x1 = Math.max(0, rect.x)
    const y1 = Math.max(0, rect.y)
    const x2 = Math.min(window.innerWidth, rect.x + rect.width)
    const y2 = Math.min(window.innerHeight, rect.y + rect.height)
    const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
    const total = Math.max(1, rect.width * rect.height)
    return area / total
  }

  function intersectsViewport(rect, margin) {
    return (
      rect.x + rect.width >= -margin &&
      rect.y + rect.height >= -margin &&
      rect.x <= window.innerWidth + margin &&
      rect.y <= window.innerHeight + margin
    )
  }

  function summarizeElement(element) {
    return {
      tagName: domTagName(element) || '',
      role: domAttribute(element, 'role') || undefined,
      name:
        trimText(
          domAttribute(element, 'aria-label') ||
            domInnerText(element) ||
            domTextContent(element) ||
            '',
          60
        ) || undefined,
      className: trimText(String(element.className || ''), 80) || undefined,
    }
  }

  function domPathHint(element) {
    const parts = []
    let current = element
    for (let depth = 0; current && domNodeType(current) === 1 && depth < 5; depth++) {
      const tag = domTagName(current)
      const elementId = domAttribute(current, 'id')
      const id = elementId ? `#${elementId}` : ''
      const parent = domParentElement(current)
      const siblings = parent
        ? Array.from(domChildren(parent)).filter(child => domTagName(child) === tag)
        : []
      const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : ''
      parts.unshift(`${tag}${id}${nth}`)
      current = parent
    }
    return parts.join('>')
  }

  function hashText(value) {
    let hash = 5381
    const text = String(value || '')
    for (let index = 0; index < text.length; index++) {
      hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0
    }
    return hash.toString(16).padStart(8, '0')
  }

  function documentTokenFor(doc) {
    if (doc.__weworkDocumentToken) return doc.__weworkDocumentToken
    const token = `doc-${Date.now()}-${Math.random().toString(16).slice(2)}`
    try {
      Object.defineProperty(doc, '__weworkDocumentToken', { value: token, configurable: true })
    } catch {
      doc.__weworkDocumentToken = token
    }
    return token
  }

  function normalizeWhitespace(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function trimText(value, maxChars) {
    const text = normalizeWhitespace(value)
    if (text.length <= maxChars) return text
    return `${text.slice(0, Math.max(0, maxChars - 3))}...`
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, Math.round(number)))
  }

  function round(value) {
    return Math.round(Number(value || 0) * 100) / 100
  }

  function isFormControl(element) {
    return ['input', 'textarea', 'select', 'button'].includes(domTagName(element))
  }

  function cssEscape(value) {
    if (window.CSS?.escape) return window.CSS.escape(value)
    return String(value).replace(/["\\]/g, '\\$&')
  }

  function safeRead(read, fallback) {
    try {
      return read()
    } catch {
      return fallback
    }
  }

  function warning(code, message, details) {
    return { code, message, ...(details ? { details } : {}) }
  }
})()
