;(() => {
  __WEWORK_VISIBILITY_HELPER__
  const input = __WEWORK_WAIT_INPUT__
  const startedAt = performance.now()
  const warnings = []
  const textWhitespace = /[\t\n\f\r ]/
  let bodyText
  const guarded = input.probeMode === 'guarded'
  const agent = guarded ? window.__WEWORK_BROWSER_AGENT__ : ensureAgentRuntime()
  if (guarded && (!agent?.waitDocumentId || agent.waitDocumentId !== input.waitState?.documentId)) {
    return { ok: false, kind: 'browser.wait', reason: 'observation_unavailable' }
  }
  // Evaluate the untrusted predicate outside the catch below, under the engine's
  // read-only guard. The host distinguishes ordinary JS exceptions from a safety rejection.
  const expressionMatched = guarded ? Boolean(input.evaluateExpression()) : undefined
  const quietMs = clampNumber(input.quietMs || input.options?.quietMs, 0, 5000, 120)
  const condition = normalizeCondition(input, expressionMatched)
  const waitId = String(input.waitId || JSON.stringify(condition))
  if (input.probeMode === 'prepare') {
    return {
      documentId: agent.waitDocumentId,
      initial: observe(condition),
      startedAt: performance.now(),
    }
  }
  const waitState = guarded ? input.waitState : initializeWaitState()

  function initializeWaitState() {
    agent.waitStates =
      agent.waitStates && typeof agent.waitStates === 'object' ? agent.waitStates : {}
    const state = agent.waitStates[waitId] || {
      initial: observe(condition),
      startedAt: performance.now(),
    }
    agent.waitStates[waitId] = state
    return state
  }

  function completeWaitState() {
    delete agent.waitStates[waitId]
  }

  try {
    const observed = observe(condition, false)
    const matched = evaluateCondition(condition, observed, waitState.initial, quietMs)
    if (matched.ok) {
      if (!guarded) completeWaitState()
      observed.textSample = trimText(renderedBodyText(), 500)
      return {
        ok: true,
        kind: 'browser.wait',
        backend: 'wkwebview-js',
        condition,
        reason: matched.reason,
        observed,
        elapsedMs: elapsed(waitState.startedAt || startedAt),
        warnings,
      }
    }

    return {
      ok: false,
      kind: 'browser.wait',
      backend: 'wkwebview-js',
      condition,
      reason: matched.reason,
      observed,
      elapsedMs: elapsed(waitState.startedAt || startedAt),
      warnings,
      error: {
        code: 'wait_condition_not_met',
        message: 'Embedded browser wait condition is not met yet.',
        recoverable: true,
        suggestedNextAction: 'wait',
      },
    }
  } catch (error) {
    return {
      ok: false,
      kind: 'browser.wait',
      backend: 'wkwebview-js',
      condition,
      reason: 'operation_failed',
      observed: observe(condition),
      elapsedMs: elapsed(waitState.startedAt || startedAt),
      warnings,
      error: {
        code: 'operation_failed',
        message: String(error?.stack || error?.message || error),
        recoverable: true,
        suggestedNextAction: 'inspect',
      },
    }
  }

  function ensureAgentRuntime() {
    const current = window.__WEWORK_BROWSER_AGENT__ || {}
    current.domRevision = Number.isFinite(current.domRevision) ? current.domRevision : 0
    current.viewportRevision = Number.isFinite(current.viewportRevision)
      ? current.viewportRevision
      : 0
    current.lastDomMutationAt = Number.isFinite(current.lastDomMutationAt)
      ? current.lastDomMutationAt
      : performance.now()
    current.lastViewportMutationAt = Number.isFinite(current.lastViewportMutationAt)
      ? current.lastViewportMutationAt
      : performance.now()
    if (!current.waitDocumentId && input.probeMode === 'prepare')
      current.waitDocumentId = input.waitId
    window.__WEWORK_BROWSER_AGENT__ = current

    if (!current.revisionObserverInstalled && document.documentElement) {
      const bumpDom = () => {
        current.domRevision += 1
        current.lastDomMutationAt = performance.now()
      }
      const bumpViewport = () => {
        current.viewportRevision += 1
        current.lastViewportMutationAt = performance.now()
      }
      new MutationObserver(bumpDom).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      })
      window.addEventListener('input', bumpDom, true)
      window.addEventListener('change', bumpDom, true)
      window.addEventListener('scroll', bumpViewport, true)
      window.addEventListener('resize', bumpViewport, true)
      window.visualViewport?.addEventListener('scroll', bumpViewport)
      window.visualViewport?.addEventListener('resize', bumpViewport)
      current.revisionObserverInstalled = true
    }
    return current
  }

  function normalizeCondition(request, expressionMatched) {
    const optionCondition =
      request.options?.condition &&
      typeof request.options.condition === 'object' &&
      !Array.isArray(request.options.condition)
        ? request.options.condition
        : {}
    // Keep the fresh literal object without spread/Object.assign: V8's
    // throwOnSideEffect read-only guard rejects CopyDataProperties.
    const condition = optionCondition
    if (
      typeof condition.selector === 'string' &&
      condition.selector &&
      !condition.selectorAttached &&
      !condition.selectorVisible
    ) {
      condition.selectorAttached = condition.selector
    }
    if (typeof condition.text === 'string' && condition.text && !condition.textVisible) {
      condition.textVisible = condition.text
    }
    if (typeof condition.url === 'string' && condition.url && !condition.urlIncludes) {
      condition.urlIncludes = condition.url
    }
    if (request.selector && !condition.selectorAttached && !condition.selectorVisible) {
      condition.selectorAttached = request.selector
    }
    if (request.text && !condition.textVisible) {
      condition.textVisible = request.text
    }
    if (request.url && !condition.urlIncludes) {
      condition.urlIncludes = request.url
    }
    if (request.expression && !condition.expression) {
      condition.expression = request.expression
    }
    if (typeof expressionMatched === 'boolean') {
      condition.expressionMatched = expressionMatched
    }
    if (request.waitUntil && !condition.waitUntil) {
      condition.waitUntil = request.waitUntil
    }
    if (Object.keys(condition).length === 0) {
      condition.waitUntil = 'pageStable'
    }
    return condition
  }

  function observe(currentCondition, includeTextSample = false) {
    const target = resolveConditionTarget(currentCondition)
    const lastDomActivityAt =
      input.options?.sinceLastAction === true
        ? Math.max(Number(agent.lastDomMutationAt || 0), Number(agent.lastActionAt || 0))
        : Number(agent.lastDomMutationAt || 0)
    return {
      url: location.href,
      title: document.title || '',
      readyState: document.readyState,
      domRevision: Number(agent.domRevision || 0),
      viewportRevision: Number(agent.viewportRevision || 0),
      domQuietMs: Math.max(0, performance.now() - lastDomActivityAt),
      viewportQuietMs: Math.max(0, performance.now() - Number(agent.lastViewportMutationAt || 0)),
      textSample: includeTextSample ? trimText(renderedBodyText(), 500) : '',
      target: target.summary,
    }
  }

  function evaluateCondition(currentCondition, observed, initialObserved, stableQuietMs) {
    const checks = []
    if (currentCondition.selectorAttached) {
      checks.push({
        ok: Boolean(query(currentCondition.selectorAttached)),
        reason: 'selector_attached',
      })
    }
    if (currentCondition.selectorVisible) {
      checks.push({
        ok: Boolean(queryVisible(currentCondition.selectorVisible)),
        reason: 'selector_visible',
      })
    }
    if (currentCondition.textVisible) {
      checks.push({
        ok: visibleTextIncludes(String(currentCondition.textVisible)),
        reason: 'text_visible',
      })
    }
    if (currentCondition.urlIncludes) {
      checks.push({
        ok: location.href.includes(String(currentCondition.urlIncludes)),
        reason: 'url_includes',
      })
    }
    if (currentCondition.urlMatches) {
      checks.push({
        ok: safeRegex(currentCondition.urlMatches).test(location.href),
        reason: 'url_matches',
      })
    }
    if (currentCondition.titleIncludes) {
      checks.push({
        ok: document.title.includes(String(currentCondition.titleIncludes)),
        reason: 'title_includes',
      })
    }
    if (currentCondition.revisionChanged) {
      const revision = currentCondition.revisionChanged
      const domChanged =
        revision === true ||
        revision === 'dom' ||
        (typeof revision === 'object' && revision.dom !== false)
      const viewportChanged =
        revision === 'viewport' || (typeof revision === 'object' && revision.viewport === true)
      checks.push({
        ok:
          (domChanged && observed.domRevision !== initialObserved.domRevision) ||
          (viewportChanged && observed.viewportRevision !== initialObserved.viewportRevision),
        reason: 'revision_changed',
      })
    }
    if (currentCondition.domStable || currentCondition.waitUntil === 'domStable') {
      checks.push({
        ok: observed.domQuietMs >= quietMsFor(currentCondition.domStable, stableQuietMs),
        reason: 'dom_stable',
      })
    }
    if (currentCondition.waitUntil === 'pageStable') {
      checks.push({
        ok:
          ['interactive', 'complete'].includes(document.readyState) &&
          observed.domQuietMs >= stableQuietMs &&
          observed.viewportQuietMs >= Math.min(stableQuietMs, 150),
        reason: 'page_stable',
      })
    }
    if (currentCondition.inputValueChanged) {
      const target = resolveConditionTarget(currentCondition.inputValueChanged)
      checks.push({
        ok:
          target.element &&
          target.summary.value !== undefined &&
          target.summary.value !== initialObserved.target?.value,
        reason: 'input_value_changed',
      })
    }
    if (currentCondition.elementGone) {
      checks.push({
        ok: !resolveConditionTarget(currentCondition.elementGone).element,
        reason: 'element_gone',
      })
    }
    if (typeof currentCondition.expressionMatched === 'boolean') {
      checks.push({
        ok: currentCondition.expressionMatched,
        reason: 'expression',
      })
    } else if (currentCondition.expression) {
      checks.push({
        ok: Boolean(safeEvaluateExpression(currentCondition.expression)),
        reason: 'expression',
      })
    }
    if (checks.length === 0) {
      checks.push({
        ok: ['interactive', 'complete'].includes(document.readyState),
        reason: 'load_finished',
      })
    }
    const failed = checks.find(check => !check.ok)
    return failed
      ? { ok: false, reason: failed.reason }
      : { ok: true, reason: checks.at(-1).reason }
  }

  function resolveConditionTarget(value) {
    if (!value || typeof value !== 'object') {
      return { element: null, summary: undefined }
    }
    if (value.ref || (value.inspectId && Number.isFinite(Number(value.index)))) {
      const resolver = window.__WEWORK_BROWSER_AGENT__?.resolveInspectElement
      const resolved =
        typeof resolver === 'function'
          ? resolver({
              ref: value.ref || undefined,
              inspectId: value.inspectId || undefined,
              index: value.index,
            })
          : { ok: false }
      if (resolved.ok) {
        return { element: resolved.element, summary: summarizeElement(resolved.element) }
      }
    }
    const selector = typeof value === 'string' ? value : value.selector
    if (selector) {
      const element = query(selector)
      return { element, summary: summarizeElement(element) }
    }
    return { element: null, summary: undefined }
  }

  function query(selector, all = false) {
    try {
      const css = String(selector).replace(/^css=/, '')
      return all ? document.querySelectorAll(css) : document.querySelector(css)
    } catch {
      warnings.push({
        code: 'selector_invalid',
        message: `Invalid selector: ${String(selector)}`,
      })
      return null
    }
  }

  function queryVisible(selector) {
    const first = query(selector)
    if (!first) return null
    // This cache belongs to one probe. Chromium's read-only guard permits a
    // fresh Map but rejects writes to WeakMap.
    const cache = createAncestorVisibilityCache(new Map())
    if (firstVisibleElement([first], cache)) return first
    return firstVisibleElement(query(selector, true) || [], cache)
  }

  function visibleTextIncludes(text) {
    const body = document.body
    const rendered = renderedBodyText()
    if (!rendered.includes(text)) return false

    const cache = createAncestorVisibilityCache(new Map())
    const bodyBlocker = findSubtreeVisibilityBlocker(body, cache)
    if (canPruneVisibilitySubtree(body, cache, bodyBlocker)) return false
    const layoutCache = { text: new Map(), boxes: new Map() }
    const partition = partitionTextTree(body, cache, text, layoutCache)
    if (partition.matched) return true
    const { blocked, deferred, mixed, omitted, leafTexts, hasUnblockedText } = partition
    if (!hasUnblockedText && text.trim()) return false

    // Keep Chromium's rendered text, including its actual whitespace and text
    // transforms. Split it only at contributions from suppressed subtrees.
    const pending = [body]
    const parts = []
    const textStyles = new Map()
    while (pending.length) {
      const node = pending.pop()
      if (omitted.has(node)) continue
      if (domNodeType(node) === 3) {
        const parent = domAssignedSlot(node) || domParentElement(node)
        const style = textParentStyle(parent, textStyles)
        if (!style.rendered) continue
        parts.push({
          value: renderedTextValue(node.nodeValue, style.transform, style.locale),
          blocked: blocked.has(node),
          transform: style.transform,
          locale: style.locale,
          layoutElement: parent,
          raw: true,
        })
      } else if (domNodeType(node) === 1) {
        if (mixed.has(node) || !('innerText' in node)) {
          pushTextChildren(pending, node)
        } else if (blocked.has(node) || deferred.has(node)) {
          // Hidden fragments are needed only if the visible fragments could
          // contain the requested text.
          parts.push({ node, blocked: true, checkLayout: deferred.has(node) })
        } else if (domChildElementCount(node) > 0 || domShadowRoot(node)) {
          pushTextChildren(pending, node)
        } else {
          const value = leafTexts.get(node) ?? domInnerText(node)
          if (!value) continue
          // A complete rendered subtree can establish a match independently of
          // text alignment in an unrelated mixed subtree.
          if (value.includes(text) && textHasLayout(node, layoutCache)) return true
          parts.push({ value, blocked: false, layoutElement: node })
        }
      }
    }
    if (!visiblePartsMayInclude(parts, text)) return false
    return renderedPartsInclude(rendered, parts, text, layoutCache)
  }

  function partitionTextTree(root, cache, text, layoutCache) {
    const blocked = new Set()
    const deferred = new Set()
    const mixed = new Set()
    const omitted = new Set()
    const leafTexts = new Map()
    const slotLayoutCache = createAncestorVisibilityCache(new Map())
    let hasUnblockedText = false
    const pending = [root]
    while (pending.length) {
      const node = pending.pop()
      const slot = domAssignedSlot(node)
      const parentElement = domParentElement(node)
      // Unassigned light DOM and slots without layout contribute no text.
      if (
        (domShadowRoot(parentElement) && !slot) ||
        (slot && findSubtreeVisibilityBlocker(slot, slotLayoutCache, undefined, textLayoutReason))
      ) {
        omitted.add(node)
        continue
      }
      if (domNodeType(node) === 1 && domFirstChild(node)) {
        // Once a parent is already mixed, an ordinary transparent sibling
        // cannot change the visible partition. Check its own layout only if
        // exact text alignment is subsequently needed.
        if (mixed.has(parentElement) && 'innerText' in node) {
          const inherited = cachedSubtreeVisibilityBlocker(node, cache)
          if (
            inherited?.reason === 'near-zero opacity' &&
            canPruneVisibilitySubtree(node, cache, inherited)
          ) {
            deferred.add(node)
            continue
          }
        }
        const style = visibilityStyle(node)
        if (textLayoutReason(node, style)) {
          omitted.add(node)
          continue
        }
        const blocker = findSubtreeVisibilityBlocker(node, cache, style)
        if (
          !blocker ||
          !('innerText' in node) ||
          !canPruneVisibilitySubtree(node, cache, blocker)
        ) {
          if (
            !blocker &&
            domChildElementCount(node) === 0 &&
            !domShadowRoot(node) &&
            'innerText' in node &&
            domTextContent(node)?.includes(text)
          ) {
            // The full partition also covers transformed text and matches
            // spanning multiple nodes.
            const value = domInnerText(node)
            leafTexts.set(node, value)
            if (value.includes(text) && textHasLayout(node, layoutCache, style)) {
              return { matched: true }
            }
          }
          pushTextChildren(pending, node, blocker ? cache.topLayerSubtrees : null)
          continue
        }
      } else if (domNodeType(node) === 3) {
        const parent = slot || parentElement
        if (!findSubtreeVisibilityBlocker(parent, cache)) {
          if (node.nodeValue.trim()) hasUnblockedText = true
          continue
        }
      } else {
        continue
      }
      blocked.add(node)
      for (
        let parent = parentElement;
        parent && !mixed.has(parent);
        parent = domParentElement(parent)
      ) {
        mixed.add(parent)
      }
    }
    return { blocked, deferred, mixed, omitted, leafTexts, hasUnblockedText }
  }

  function renderedBodyText() {
    bodyText ??= domInnerText(document.body) || ''
    return bodyText
  }

  function hasTextLayout(element) {
    const rect = domRect(element)
    return rect.width > 0 && rect.height > 0
  }

  function textHasLayout(element, cache, computed) {
    if (!element) return false
    const known = cache.text.get(element)
    if (known !== undefined) return known
    const style = computed ?? visibilityStyle(element)
    const visible =
      style.visibility !== 'hidden' &&
      style.visibility !== 'collapse' &&
      Number.parseFloat(style.fontSize) !== 0 &&
      textBoxHasLayout(element, cache.boxes, style)
    cache.text.set(element, visible)
    return visible
  }

  function textBoxHasLayout(element, cache, style) {
    const visited = new Set()
    let visible = false
    for (let parent = element; parent && !visited.has(parent); parent = visibilityParent(parent)) {
      if (cache.has(parent)) {
        visible = cache.get(parent)
        break
      }
      visited.add(parent)
      const parentStyle = parent === element ? style : visibilityStyle(parent)
      if (parentStyle.display === 'contents') continue
      const rect = domRect(parent)
      if (rect.width > 0 && rect.height > 0) {
        visible = true
        break
      }
      // Text can paint outside a zero-sized box when overflow is visible.
      // A positive layout size collapsed by a transform cannot paint text.
      if (
        (rect.width <= 0 && Number(parent.offsetWidth) > 0) ||
        (rect.height <= 0 && Number(parent.offsetHeight) > 0) ||
        (rect.width <= 0 && parentStyle.overflowX !== 'visible') ||
        (rect.height <= 0 && parentStyle.overflowY !== 'visible')
      )
        break
    }
    for (const parent of visited) cache.set(parent, visible)
    return visible
  }

  function textLayoutReason(element, style = visibilityStyle(element)) {
    return style.display === 'none' ||
      (style.display !== 'contents' && style.contentVisibility === 'hidden')
      ? 'suppressed text layout'
      : null
  }

  function textParentStyle(parent, cache) {
    let result = cache.get(parent)
    if (!result) {
      const style = visibilityStyle(parent)
      // Chromium exposes the effective language used for CSS text transforms.
      const locale = style.webkitLocale || ''
      result = {
        rendered:
          style.visibility !== 'hidden' &&
          style.visibility !== 'collapse' &&
          ('innerText' in parent || hasTextLayout(parent)),
        transform: style.textTransform || '',
        locale: locale.startsWith('"') ? locale.slice(1, -1) : '',
      }
      cache.set(parent, result)
    }
    return result
  }

  function pushTextChildren(pending, element, priority = null) {
    if (
      domTagName(element) === 'details' &&
      !element.open &&
      visibilityStyle(element, '::details-content').contentVisibility === 'hidden'
    ) {
      const summary = element.querySelector(':scope > summary')
      if (summary) pending.push(summary)
      return
    }
    const children = domChildNodes(element)
    for (let index = children.length - 1; index >= 0; index--) {
      if (!priority?.get(children[index])) pending.push(children[index])
    }
    // The partition only needs the set of blocked branches. It can confirm
    // visible top-layer text before examining ordinary transparent siblings.
    if (priority) {
      for (let index = children.length - 1; index >= 0; index--) {
        if (priority.get(children[index])) pending.push(children[index])
      }
    }
  }

  function renderedPartsInclude(rendered, parts, text, layoutCache) {
    let offset = 0
    let visibleStart = 0
    let matched = false
    let visibleSpans = []
    for (const part of parts) {
      if (part.checkLayout && textLayoutReason(part.node)) continue
      const value = part.node ? domInnerText(part.node) : part.value
      if (part.node && !value) continue
      const span = renderedPartSpan(rendered, offset, part, value || '')
      if (!span) return false
      offset = span.end
      if (part.blocked) {
        matched ||= renderedLayoutMatch(
          rendered,
          text,
          visibleStart,
          span.start,
          visibleSpans,
          layoutCache
        )
        visibleStart = offset
        visibleSpans = []
      } else if (span.end > span.start) {
        visibleSpans.push({ start: span.start, end: span.end, element: part.layoutElement })
      }
    }
    // Do not match unaccounted-for text if a node's context changes its
    // contribution to innerText.
    return (
      skipTextWhitespace(rendered, offset) === rendered.length &&
      (matched ||
        renderedLayoutMatch(
          rendered,
          text,
          visibleStart,
          rendered.length,
          visibleSpans,
          layoutCache
        ))
    )
  }

  // Layout reads are needed only for the text spans that can establish a match.
  // Skip failed spans entirely so overlapping candidate matches cannot recheck
  // the same suppressed fragment repeatedly.
  function renderedLayoutMatch(rendered, text, from, to, spans, cache) {
    let start = rendered.indexOf(text, from)
    let first = 0
    while (start !== -1 && start + text.length <= to) {
      const end = start + text.length
      while (first < spans.length && spans[first].end <= start) first++
      let next = first
      while (next < spans.length && spans[next].start < end) {
        if (!textHasLayout(spans[next].element, cache)) break
        next++
      }
      if (next === spans.length || spans[next].start >= end) return true
      start = rendered.indexOf(text, spans[next].end)
      first = next + 1
    }
    return false
  }

  function visiblePartsMayInclude(parts, text) {
    const wanted = text.replace(/[\t\n\f\r ]+/g, '')
    if (!wanted) return true
    const fragments = []
    let hasContextualText = false
    for (const part of parts) {
      if (part.blocked) continue
      const value = part.value.replace(/[\t\n\f\r ]+/g, '')
      if (!value) continue
      // Capitalization can be resolved only against Chromium's actual
      // rendered characters. Keep those cases on the exact alignment path.
      if (part.raw && part.transform.includes('capitalize')) return true
      // Pseudo-elements such as ::first-letter can transform raw text even
      // when the parent has no text-transform. This is only a prefilter:
      // the final match still uses Chromium's exact rendered string and layout.
      hasContextualText ||= part.raw === true
      fragments.push(value)
    }
    // Any successful exact match must also appear in the visible text with
    // collapsible whitespace and suppressed contributions removed.
    const visible = fragments.join('')
    if (visible.includes(wanted)) return true
    if (!hasContextualText) return false
    const upper = visible.toUpperCase()
    const wantedUpper = wanted.toUpperCase()
    if (upper.includes(wantedUpper)) return true
    // Dotted I and its combining dot may change during locale casing. Keep
    // other accents in the prefilter so unrelated hidden text stays cheap.
    const withoutDot = value => value.replace(/İ/g, 'I').replace(/\u0307/g, '')
    if (
      (/[İ\u0307]/.test(upper) || /[İ\u0307]/.test(wantedUpper)) &&
      withoutDot(upper).includes(withoutDot(wantedUpper))
    )
      return true
    // Other locale-specific casing can make the approximate comparison
    // inconclusive; only these raw fragments need exact rendered alignment.
    return parts.some(part => {
      if (part.blocked || !part.raw || !part.locale || !/[^\x00-\x7f]/.test(part.value))
        return false
      const fold = value => withoutDot(value.toUpperCase())
      const value = fold(part.value)
      return (
        fold(textCase(part.value, true, part.locale)) !== value ||
        fold(textCase(part.value, false, part.locale)) !== value
      )
    })
  }

  function renderedTextValue(value, transform, locale) {
    if (transform.includes('uppercase')) value = textCase(value, true, locale)
    if (transform.includes('lowercase')) value = textCase(value, false, locale)
    return value
  }

  function renderedPartSpan(rendered, offset, part, value) {
    const first = value.search(/[^\t\n\f\r ]/)
    if (first < 0) {
      if (!part.raw && rendered.startsWith(value, offset)) {
        return { start: offset, end: offset + value.length }
      }
      return {
        start: offset,
        end: part.blocked ? skipTextWhitespace(rendered, offset) : offset,
      }
    }
    const contentStart = skipTextWhitespace(rendered, offset)
    // Native innerText fragments include the whitespace actually owned by
    // their subtree. Preserve that boundary before matching raw text nodes.
    const nativeStart = contentStart - first
    if (!part.raw && nativeStart >= offset && rendered.startsWith(value, nativeStart)) {
      return { start: nativeStart, end: nativeStart + value.length }
    }
    const start = first === 0 ? contentStart : offset
    // V8's read-only evaluator rejects the string iterator used by for-of.
    for (let index = 0; index < value.length; ) {
      const character = String.fromCodePoint(value.codePointAt(index))
      index += character.length
      if (textWhitespace.test(character)) continue
      offset = skipTextWhitespace(rendered, offset)
      if (rendered.startsWith(character, offset)) {
        offset += character.length
        continue
      }
      if (!part.raw || offset >= rendered.length) return null
      const upper = textCase(character, true, part.locale)
      const lower = textCase(character, false, part.locale)
      if (rendered.startsWith(upper, offset)) {
        offset += upper.length
      } else if (rendered.startsWith(lower, offset)) {
        offset += lower.length
      } else {
        const actual = String.fromCodePoint(rendered.codePointAt(offset))
        if (textCase(actual, true, part.locale) !== upper) return null
        offset += actual.length
      }
    }
    if (part.blocked && textWhitespace.test(value[value.length - 1])) {
      offset = skipTextWhitespace(rendered, offset)
    }
    return { start, end: offset }
  }

  function skipTextWhitespace(value, offset) {
    while (offset < value.length && textWhitespace.test(value[offset])) offset++
    return offset
  }

  function textCase(value, uppercase, locale) {
    if (locale) {
      try {
        return uppercase ? value.toLocaleUpperCase(locale) : value.toLocaleLowerCase(locale)
      } catch {
        // An invalid page language uses the default Unicode casing.
      }
    }
    return uppercase ? value.toUpperCase() : value.toLowerCase()
  }

  function visibilityFor(element, rect = domRect(element)) {
    const visible = !elementVisibilityBlocker(element, rect)
    const inViewport =
      rect.x + rect.width >= 0 &&
      rect.y + rect.height >= 0 &&
      rect.x <= window.innerWidth &&
      rect.y <= window.innerHeight
    return { visible, inViewport }
  }

  function summarizeElement(element) {
    if (!element) return undefined
    const value = valueFor(element)
    const rect = domRect(element)
    return {
      tagName: domTagName(element),
      id: element.id || undefined,
      name: trimText(
        domAttribute(element, 'aria-label') ||
          domAttribute(element, 'title') ||
          domInnerText(element) ||
          domTextContent(element) ||
          '',
        120
      ),
      value,
      visible: visibilityFor(element, rect).visible,
      rect: {
        x: round(rect.x),
        y: round(rect.y),
        width: round(rect.width),
        height: round(rect.height),
      },
    }
  }

  function valueFor(element) {
    if (!element || !element.isConnected) return undefined
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      if ((domAttribute(element, 'type') || '').toLowerCase() === 'password') return '[redacted]'
      return String(element.value || '')
    }
    if (element instanceof HTMLSelectElement) {
      return Array.from(element.selectedOptions || [])
        .map(option => option.value)
        .join(',')
    }
    if (element.isContentEditable) return domInnerText(element) || domTextContent(element) || ''
    return undefined
  }

  function safeRegex(pattern) {
    try {
      return new RegExp(String(pattern))
    } catch {
      warnings.push({
        code: 'regex_invalid',
        message: `Invalid wait regex: ${String(pattern)}`,
      })
      return /a^/
    }
  }

  function safeEvaluateExpression(expression) {
    try {
      return Function(`"use strict"; return (${String(expression)});`)()
    } catch {
      return false
    }
  }

  function quietMsFor(value, fallback) {
    if (typeof value === 'number') return clampNumber(value, 0, 5000, fallback)
    if (value && typeof value === 'object') return clampNumber(value.quietMs, 0, 5000, fallback)
    return fallback
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, number))
  }

  function trimText(value, maxChars) {
    const text = String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
    return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 3))}...`
  }

  function round(value) {
    return Math.round(Number(value || 0) * 100) / 100
  }

  function elapsed(start) {
    return Math.round(performance.now() - start)
  }
})()
