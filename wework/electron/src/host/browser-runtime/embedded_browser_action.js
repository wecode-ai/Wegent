;(() => {
  __WEWORK_VISIBILITY_HELPER__
  const input = __WEWORK_ACTION_INPUT__
  const startedAt = performance.now()
  const warnings = []
  const agent = ensureAgentRuntime()
  const action = input.action
  const approvedTarget =
    typeof __WEWORK_APPROVED_DOM_TARGET__ === 'undefined' ? null : __WEWORK_APPROVED_DOM_TARGET__
  const deadlineEpochMs =
    typeof input.deadlineEpochMs === 'number' && Number.isFinite(input.deadlineEpochMs)
      ? input.deadlineEpochMs
      : null
  const expiredFailure = () =>
    failure(
      action,
      {
        ok: false,
        error: errorObject(
          'action_expired',
          'Browser action deadline elapsed before execution.',
          'inspect'
        ),
      },
      startedAt,
      warnings
    )
  const isExpired = () => deadlineEpochMs !== null && Date.now() > deadlineEpochMs

  try {
    if (isExpired()) return expiredFailure()
    const target = resolveTarget(input)
    if (!target.ok) {
      return approvedTarget
        ? approvalTargetChangedFailure()
        : failure(action, target, startedAt, warnings)
    }

    if (action === 'locate') return target.result
    const requestedElement = target.element
    const textAction = action === 'fill' || action === 'type'
    const edit = textAction ? resolveTextEdit(requestedElement) : null
    if (edit) target.element = edit.input
    const surface = edit?.surface ?? requestedElement
    let selection
    const approvedTargetIsCurrent = () => {
      if (!approvedTarget) return true
      if (action === 'select' && domTagName(target.element) === 'select') {
        selection = resolveSelection(target.element, input.options || {}, input.text)
      }
      return sameApprovalTarget(
        approvedTarget,
        requestedElement,
        target.element,
        surface,
        selection
      )
    }
    if (!approvedTargetIsCurrent()) {
      return approvalTargetChangedFailure()
    }
    if (!target.scrollOrigin && !target.summary?.coordinateTarget) {
      const scrollTarget = target.element.isContentEditable ? target.element : surface
      const blocker = elementVisibilityBlocker(scrollTarget, domRect(scrollTarget))
      if (blocker) {
        const result = errorResult(
          'element_not_visible',
          `Target element is not visible (${blocker}).`,
          'inspect'
        )
        return failure(action, result, startedAt, warnings, target, observePage(target.element))
      }
      scrollTarget.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' })
    }

    const preflight = inspectPreflight(target, action, surface)
    warnings.push(...preflight.warnings)
    if (!preflight.ok) {
      return failure(action, preflight, startedAt, warnings, target, observePage(target.element))
    }

    let risk = classifyActionRisk(action, target.element, input.text || '', preflight.summary)
    if (target.element !== requestedElement && risk.risk !== 'high') {
      risk = classifyActionRisk(action, requestedElement, input.text || '', preflight.summary)
    }
    if (action === 'click' && !input.options?.riskApproved && risk.risk !== 'high') {
      const control = labelControlFor(activationLabelFor(target.element))
      if (control) risk = classifyActionRisk(action, control, '', preflight.summary)
    }
    if (risk.risk === 'high' && !input.options?.riskApproved) {
      return approvalRequired(
        action,
        risk,
        startedAt,
        warnings,
        target,
        observePage(target.element),
        preflight,
        requestedElement,
        surface
      )
    }

    if (input.previewOnly) {
      return {
        ok: true,
        action,
        backend: 'wkwebview-js',
        previewOnly: true,
        target: {
          ...target.summary,
          ...preflight.summary,
        },
        elapsedMs: elapsed(startedAt),
        warnings,
      }
    }

    const before = observePage(target.element)
    if (isExpired()) return expiredFailure()
    if (!approvedTargetIsCurrent()) {
      return approvalTargetChangedFailure()
    }

    const execution = executeAction(
      action,
      target.element,
      input.text || '',
      edit,
      approvedTargetIsCurrent,
      selection
    )
    agent.lastActionAt = performance.now()
    warnings.push(...execution.warnings)
    if (!execution.ok) return failure(action, execution, startedAt, warnings, target, before)

    const after = observePage(target.element)
    const effect = effectFor(before, after)
    const effectObserved = hasObservableEffect(effect)
    const outcome = effectObserved ? 'effect_observed' : 'dispatched_unverified'
    if (!effectObserved) {
      warnings.push(
        warning('no_observable_effect', `${action} was dispatched but no page change was observed.`)
      )
    }

    return {
      ok: true,
      action,
      backend: 'wkwebview-js',
      executionKind: 'synthetic-event',
      synthetic: true,
      outcome,
      effectObserved,
      target: {
        ...target.summary,
        ...preflight.summary,
      },
      before,
      after,
      effect,
      elapsedMs: elapsed(startedAt),
      warnings,
    }
  } catch (error) {
    return {
      ok: false,
      action,
      backend: 'wkwebview-js',
      executionKind: 'synthetic-event',
      synthetic: true,
      target: {},
      before: observePage(null),
      after: observePage(null),
      effect: emptyEffect(),
      elapsedMs: elapsed(startedAt),
      warnings,
      diagnostics: requestDiagnostics(),
      error: {
        code: 'operation_failed',
        message: String(error?.stack || error?.message || error),
        recoverable: true,
        suggestedNextAction: 'inspect',
      },
    }
  }

  function approvalTargetChangedFailure() {
    return failure(action, approvalTargetChangedResult(), startedAt, warnings)
  }

  function approvalTargetChangedResult() {
    return {
      ok: false,
      error: errorObject(
        'approval_target_changed',
        'The approved browser document or target changed.',
        'inspect'
      ),
      warnings: [],
    }
  }

  function activationLabelFor(element) {
    const label = element.closest?.('label')
    if (label?.namespaceURI !== 'http://www.w3.org/1999/xhtml') return null
    // Native label activation ignores interactive descendants and their children.
    const interactive = element.closest?.(
      'a[href], audio[controls], button, details, embed, iframe, img[usemap], input:not([type="hidden" i]), select, textarea, video[controls]'
    )
    return interactive && label.contains(interactive) ? null : label
  }

  function labelControlFor(label) {
    if (!label) return null
    return nativeDomGetter(window.HTMLLabelElement.prototype, 'control')(label)
  }

  function approvalFormFor(node) {
    const interfaceName = {
      button: 'HTMLButtonElement',
      fieldset: 'HTMLFieldSetElement',
      input: 'HTMLInputElement',
      label: 'HTMLLabelElement',
      object: 'HTMLObjectElement',
      output: 'HTMLOutputElement',
      select: 'HTMLSelectElement',
      textarea: 'HTMLTextAreaElement',
    }[domTagName(node)]
    const prototype = interfaceName && window[interfaceName]?.prototype
    const getter = prototype && Object.getOwnPropertyDescriptor(prototype, 'form')?.get
    const candidate =
      getter && node.namespaceURI === 'http://www.w3.org/1999/xhtml'
        ? getter.call(node)
        : node.closest?.('form')
    return isVisibilityElement(candidate) ? candidate : null
  }

  function approvalTargetSnapshot(requested, element, surface, selection) {
    const label = action === 'click' ? activationLabelFor(element) : null
    const control = labelControlFor(label)
    return {
      document,
      url: location.href,
      label,
      control,
      selection:
        action === 'select' && domTagName(element) === 'select'
          ? selectionSnapshot(
              selection ?? resolveSelection(element, input.options || {}, input.text)
            )
          : null,
      nodes: Array.from(new Set([requested, element, surface, label, control].filter(Boolean))).map(
        node => {
          const doc = domOwnerDocument(node)
          const form = approvalFormFor(node)
          const role = inferRole(node)
          return {
            node,
            document: doc,
            form,
            fingerprint: JSON.stringify([
              doc.location?.href,
              doc.baseURI,
              domTagName(node),
              role,
              accessibleName(node, role),
              ...[
                'id',
                'name',
                'type',
                'href',
                'target',
                'contenteditable',
                'for',
                'form',
                'formaction',
                'formmethod',
                'formtarget',
                'formenctype',
                'value',
              ].map(name => domAttribute(node, name)),
              ...['action', 'method', 'target', 'enctype'].map(name => domAttribute(form, name)),
            ]),
          }
        }
      ),
    }
  }

  function sameApprovalTarget(expected, requested, element, surface, selection) {
    const current = approvalTargetSnapshot(requested, element, surface, selection)
    return (
      expected.document === current.document &&
      expected.url === current.url &&
      expected.label === current.label &&
      expected.control === current.control &&
      sameSelection(expected.selection, current.selection) &&
      expected.nodes.length === current.nodes.length &&
      current.nodes.every((entry, index) => {
        const previous = expected.nodes[index]
        return (
          entry.node.isConnected &&
          previous.node === entry.node &&
          previous.document === entry.document &&
          previous.form === entry.form &&
          previous.fingerprint === entry.fingerprint
        )
      })
    )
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

  function resolveTarget(request) {
    if (request.options?.locator) return resolveChain(request.options.locator)
    if (action === 'locate')
      return errorResult('invalid_locator', 'A locator chain is required.', 'inspect')
    const index = Number(request.index)
    const hasIndex =
      request.index !== null && request.index !== undefined && Number.isInteger(index) && index >= 0
    if (request.ref || hasIndex) {
      const browserAgent = window.__WEWORK_BROWSER_AGENT__
      const resolver =
        typeof browserAgent?.resolveInspectElement === 'function'
          ? browserAgent.resolveInspectElement
          : fallbackResolveInspectElement
      if (typeof resolver !== 'function') {
        return errorResult(
          'stale_inspect',
          'No inspect registry is available. Run browser_inspect again.',
          'inspect'
        )
      }
      const resolved = resolver({
        ref: request.ref || undefined,
        inspectId: request.inspectId || undefined,
        index: hasIndex ? index : undefined,
      })
      if (!resolved.ok) {
        return errorResult(
          resolved.errorCode || 'element_not_found',
          resolved.message || 'Inspect target could not be resolved.',
          'inspect'
        )
      }
      return {
        ok: true,
        element: resolved.element,
        summary: {
          ref: resolved.ref,
          inspectId: resolved.inspectId,
          index: resolved.index,
          frameId: resolved.frameId,
          role: resolved.role,
          name: resolved.name,
          rect: resolved.viewportRect || resolved.rect,
          localRect: resolved.rect,
          viewportRect: resolved.viewportRect,
        },
      }
    }

    if (request.selector) {
      const selector = String(request.selector).replace(/^css=/, '')
      let matches
      try {
        matches = Array.from(document.querySelectorAll(selector))
      } catch {
        return errorResult('selector_invalid', `Invalid selector: ${selector}`, 'inspect')
      }
      if (matches.length === 0) {
        return errorResult(
          'element_not_found',
          `No element matched selector: ${selector}`,
          'inspect'
        )
      }
      let selected = matches[0]
      if (matches.length > 1) {
        const visibleMatch = firstVisibleElement(matches, createAncestorVisibilityCache())
        if (visibleMatch) selected = visibleMatch
        warnings.push(
          warning(
            'ambiguous_selector',
            visibleMatch && visibleMatch !== matches[0]
              ? `Selector matched ${matches.length} elements; using first visible.`
              : `Selector matched ${matches.length} elements; using first.`
          )
        )
      }
      return {
        ok: true,
        element: selected,
        summary: { selector },
      }
    }

    const semanticRole = typeof request.role === 'string' ? request.role.trim() : ''
    const semanticName = typeof request.name === 'string' ? normalizeWhitespace(request.name) : ''
    const exactMatch = request.exact === true
    const hasWantedName =
      typeof request.name === 'string' && (exactMatch || semanticName.length > 0)
    if (semanticRole || semanticName) {
      return resolveSemanticTarget(semanticRole, semanticName, exactMatch, hasWantedName)
    }

    const { x, y } = request
    const hasPoint = Number.isFinite(x) && Number.isFinite(y)
    if (hasPoint && (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight)) {
      return errorResult(
        'coordinate_out_of_viewport',
        `Coordinates (${x}, ${y}) are outside the viewport.`,
        'inspect'
      )
    }

    // Scrolling uses a position or focus as its origin, without activating the element.
    if (action === 'scroll') {
      const origin = hasPoint ? deepestElementFromPoint(document, x, y) : document.activeElement
      return {
        ok: true,
        scrollOrigin: true,
        element: origin || document.body || document.documentElement,
        summary: { source: 'smartScroll', ...(hasPoint ? { x, y, coordinateTarget: true } : {}) },
      }
    }

    if (hasPoint) {
      const element = closestActionable(deepestElementFromPoint(document, x, y))
      if (!element) {
        return errorResult(
          'element_not_actionable',
          'No actionable element was found at the requested coordinates.',
          'inspect'
        )
      }
      warnings.push(
        warning('coordinate_without_screenshot', 'Coordinate click has no screenshot id.')
      )
      return {
        ok: true,
        element,
        summary: { x, y, coordinateTarget: true },
      }
    }

    if (action === 'press') {
      return {
        ok: true,
        element: document.activeElement || document.body || document.documentElement,
        summary: { source: 'activeElement' },
      }
    }

    if ((action === 'type' || action === 'fill') && isEditable(document.activeElement)) {
      return {
        ok: true,
        element: document.activeElement,
        summary: { source: 'activeElement' },
      }
    }

    return errorResult(
      'element_not_found',
      'No target was provided and no editable element is focused.',
      'inspect'
    )
  }

  function fallbackResolveInspectElement(request) {
    const current = window.__WEWORK_BROWSER_AGENT__
    if (!current || !Array.isArray(current.inspectRegistries)) {
      return { ok: false, errorCode: 'stale_inspect', message: 'No inspect registry is available.' }
    }
    const registry = request.ref
      ? current.inspectRegistries.find(item => item.refs?.[request.ref])
      : request.inspectId
        ? current.inspectRegistries.find(item => item.inspectId === request.inspectId)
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
      request.ref ||
      registry.indexToRef?.[String(request.index)] ||
      registry.indexToRef?.[Number(request.index)]
    const record = ref ? registry.refs?.[ref] : null
    if (!record) {
      return { ok: false, errorCode: 'element_not_found', message: 'Inspect target was not found.' }
    }
    if (!record.actionable) {
      return {
        ok: false,
        errorCode: 'element_not_actionable',
        message: 'Inspect target is not actionable.',
      }
    }
    if (!record.element || !record.element.isConnected) {
      return { ok: false, errorCode: 'stale_ref', message: 'Inspect target is detached.' }
    }
    const viewportRect = viewportRectFor(record.element)
    return {
      ok: true,
      element: record.element,
      ref,
      inspectId: registry.inspectId,
      index: record.index,
      frameId: record.frameId,
      role: record.role,
      name: accessibleName(record.element),
      rect: viewportRect,
      localRect: rectFor(record.element),
      viewportRect,
    }
  }

  function inspectPreflight({ element, scrollOrigin }, actionName, surface) {
    if (!element || !element.isConnected) {
      return errorResult('stale_ref', 'Target element is detached.', 'inspect')
    }
    if (scrollOrigin) {
      const { viewportRect } = geometryFor(element)
      return {
        ok: true,
        summary: { tagName: domTagName(element), role: inferRole(element), viewportRect },
        warnings: [],
      }
    }
    const summary = summarizeElement(element)
    const hitElement = element.isContentEditable ? element : surface
    const clip = hitElement !== surface ? domRect(surface) : null
    const geometry = geometryFor(hitElement, clip)
    const visibility = visibilityFor(hitElement, geometry, clip)
    const states = statesFor(element)
    if (surface !== element) states.push(...statesFor(surface))
    const preflightWarnings = []
    if (geometry.approximate) {
      preflightWarnings.push(
        warning(
          'frame_transform_approximate',
          'A parent frame uses a rotated or skewed transform; coordinates are approximate.'
        )
      )
    }

    if (!visibility.visible) {
      return errorResult(
        'element_not_visible',
        `Target element is not visible (${visibility.blocker}).`,
        'inspect'
      )
    }
    if (!visibility.inViewport) {
      return errorResult(
        'element_not_visible',
        'Target element is outside the viewport.',
        'scroll_then_inspect'
      )
    }
    if (visibility.occluded) {
      return errorResult(
        'element_occluded',
        visibility.occlusionStage === 'ancestor_frame'
          ? 'The target frame is covered by another element in a parent document.'
          : 'Target element is covered by another element.',
        'inspect'
      )
    }
    if (states.includes('disabled') || states.includes('aria-disabled')) {
      return errorResult('element_not_actionable', 'Target element is disabled.', 'inspect')
    }
    if (['click', 'type', 'fill'].includes(actionName) && inputType(element) === 'file') {
      return errorResult(
        'unsupported_file_input',
        'File input requires the user to choose local files.',
        'user_control'
      )
    }
    if (
      (actionName === 'type' || actionName === 'fill') &&
      (!isEditable(element) ||
        [element, surface].some(node => domAttribute(node, 'aria-readonly') === 'true'))
    ) {
      return errorResult('element_not_editable', 'Target element is not editable.', 'inspect')
    }
    if (actionName === 'click' && !isClickActionable(element)) {
      preflightWarnings.push(
        warning('actionability_heuristic', 'Click target actionability is heuristic.')
      )
    }
    if (actionName === 'select' && domTagName(element) !== 'select') {
      return errorResult(
        'unsupported_select_target',
        'Select action requires a native select element.',
        'inspect'
      )
    }
    if (actionName === 'setChecked' && !isCheckable(element)) {
      return errorResult(
        'unsupported_select_target',
        'setChecked action requires a checkbox or radio input.',
        'inspect'
      )
    }

    return {
      ok: true,
      summary: {
        ...summary,
        rect: geometry.viewportRect,
        localRect: geometry.rect,
        viewportRect: geometry.viewportRect,
        framePath: geometry.framePath,
        scaleX: geometry.scaleX,
        scaleY: geometry.scaleY,
        visible: visibility.visible,
        inViewport: visibility.inViewport,
        actionable: true,
        states,
      },
      warnings: preflightWarnings,
    }
  }

  function executeAction(actionName, element, text, edit, approvedTargetIsCurrent, selection) {
    if (actionName === 'click') {
      element.focus?.({ preventScroll: true })
      if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
      const rect = rectFor(element)
      const clientX = rect.x + rect.width / 2
      const clientY = rect.y + rect.height / 2
      const mouseInit = { bubbles: true, cancelable: true, composed: true, clientX, clientY }
      const view = domOwnerDocument(element).defaultView || window
      const PointerEventCtor = view.PointerEvent
      const MouseEventCtor = view.MouseEvent || MouseEvent
      if (typeof PointerEventCtor === 'function') {
        for (const type of ['pointerover', 'pointerenter']) {
          element.dispatchEvent(
            new PointerEventCtor(type, {
              ...mouseInit,
              bubbles: type !== 'pointerenter',
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
              buttons: 0,
            })
          )
        }
      }
      element.dispatchEvent(new MouseEventCtor('mouseover', mouseInit))
      if (typeof PointerEventCtor === 'function') {
        element.dispatchEvent(
          new PointerEventCtor('pointermove', {
            ...mouseInit,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            buttons: 0,
          })
        )
      }
      element.dispatchEvent(new MouseEventCtor('mousemove', mouseInit))
      if (typeof PointerEventCtor === 'function') {
        element.dispatchEvent(
          new PointerEventCtor('pointerdown', {
            ...mouseInit,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
          })
        )
      }
      element.dispatchEvent(new MouseEventCtor('mousedown', { ...mouseInit, buttons: 1 }))
      if (typeof PointerEventCtor === 'function') {
        element.dispatchEvent(
          new PointerEventCtor('pointerup', {
            ...mouseInit,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 0,
          })
        )
      }
      element.dispatchEvent(new MouseEventCtor('mouseup', mouseInit))
      // Focus and pointer listeners can synchronously change the target.
      if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
      if (typeof element.click === 'function') {
        element.click()
      } else {
        element.dispatchEvent(new MouseEventCtor('click', mouseInit))
      }
      return {
        ok: true,
        warnings: [
          warning('synthetic_event', 'Click was dispatched with DOM synthetic events.'),
          warning(
            'trusted_input_not_available',
            'The click used synthetic DOM events rather than trusted browser input.'
          ),
        ],
      }
    }

    if (actionName === 'hover') {
      element.focus?.({ preventScroll: true })
      const rect = rectFor(element)
      const clientX = rect.x + rect.width / 2
      const clientY = rect.y + rect.height / 2
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
        element.dispatchEvent(
          new MouseEvent(type, {
            bubbles: !['pointerenter', 'mouseenter'].includes(type),
            cancelable: true,
            clientX,
            clientY,
          })
        )
      }
      return {
        ok: true,
        warnings: [
          warning('synthetic_hover', 'Hover was dispatched with DOM synthetic events.'),
          warning('css_hover_not_guaranteed', 'CSS :hover state may require trusted input.'),
        ],
      }
    }

    if (actionName === 'focus') {
      element.focus?.({ preventScroll: true })
      const activeElement = domOwnerDocument(element).activeElement
      if (activeElement !== element && !element.contains(activeElement)) {
        return {
          ok: false,
          error: errorObject('focus_rejected', 'Page did not keep focus on the target.', 'inspect'),
          warnings: [],
        }
      }
      return { ok: true, warnings: [] }
    }

    if (actionName === 'press') {
      return pressKey(element, input.key || text)
    }

    if (actionName === 'select') {
      return selectOption(
        element,
        selection ?? resolveSelection(element, input.options || {}, text)
      )
    }

    if (actionName === 'setChecked') {
      return setChecked(element, input.options || {}, approvedTargetIsCurrent)
    }

    if (actionName === 'scrollIntoView') {
      const before = scrollStateFor(nearestScrollContainer(element))
      element.scrollIntoView?.({ block: 'center', inline: 'nearest' })
      const container = nearestScrollContainer(element)
      const after = scrollStateFor(container)
      return {
        ok: true,
        warnings: scrollWarnings(container, before, after),
      }
    }

    if (actionName === 'scroll') {
      return scrollSmart(element, input.options || {})
    }

    const fill = actionName === 'fill'
    const written = edit
      ? writeEditorText(element, String(text), fill, approvedTargetIsCurrent)
      : writeText(element, text, fill, approvedTargetIsCurrent)
    return {
      ok: written.ok,
      error: written.error,
      warnings: [
        warning('synthetic_event', `${actionName} was dispatched with DOM synthetic events.`),
        ...written.warnings,
      ],
    }
  }

  function pressKey(element, keyText) {
    const key = normalizeKey(keyText)
    if (!key) {
      return {
        ok: false,
        error: errorObject('unsupported_key', 'Press action requires a key.', 'inspect'),
        warnings: [],
      }
    }
    const target = element || document.activeElement || document.body
    target.focus?.({ preventScroll: true })
    const eventInit = keyboardEventInit(key)
    target.dispatchEvent(new KeyboardEvent('keydown', eventInit))
    if (key.length === 1) {
      target.dispatchEvent(new KeyboardEvent('keypress', eventInit))
    }
    target.dispatchEvent(new KeyboardEvent('keyup', eventInit))
    return {
      ok: true,
      warnings: [
        warning('synthetic_keyboard_event', 'Key press was dispatched with DOM synthetic events.'),
        ...(eventInit.key === 'Tab'
          ? [warning('tab_focus_not_guaranteed', 'Synthetic Tab may not move browser focus.')]
          : []),
        ...(eventInit.metaKey || eventInit.ctrlKey || eventInit.altKey
          ? [warning('shortcut_may_be_ignored', 'Page or browser may ignore synthetic shortcut.')]
          : []),
      ],
    }
  }

  function resolveSelection(element, options, fallbackText) {
    const rawValues = Array.isArray(options.values)
      ? options.values
      : options.value !== undefined
        ? [options.value]
        : fallbackText
          ? [fallbackText]
          : []
    const by = options.by || 'value'
    const values = new Set(rawValues.map(value => String(value)))
    const available = element.options || []
    const multiple = element.multiple
    const selected = []
    if (by === 'index') {
      for (const value of values) {
        const index = Number(value)
        if (
          Number.isSafeInteger(index) &&
          index >= 0 &&
          index < available.length &&
          String(index) === value
        ) {
          selected.push(available[index])
        }
      }
      selected.sort((a, b) => a.index - b.index)
      if (!multiple && selected.length > 1) selected.length = 1
    } else {
      for (const option of available) {
        const candidate =
          by === 'label'
            ? normalizeWhitespace(option.label || option.textContent)
            : String(option.value)
        if (values.has(candidate)) {
          selected.push(option)
          if (!multiple) break
        }
      }
    }
    return { available, selected, multiple, hasValues: values.size > 0 }
  }

  function selectionSnapshot({ multiple, selected }) {
    return {
      multiple,
      options: selected.map(node => ({ node, value: node.value, label: node.label })),
    }
  }

  function sameSelection(expected, current) {
    if (!expected || !current) return expected === current
    return (
      expected.multiple === current.multiple &&
      expected.options.length === current.options.length &&
      current.options.every((option, index) => {
        const previous = expected.options[index]
        return (
          option.node === previous.node &&
          option.value === previous.value &&
          option.label === previous.label
        )
      })
    )
  }

  function selectOption(element, { available, selected, hasValues }) {
    if (!hasValues) {
      return {
        ok: false,
        error: errorObject(
          'option_not_found',
          'Select action requires at least one value.',
          'inspect'
        ),
        warnings: [],
      }
    }
    if (selected.length === 0) {
      return {
        ok: false,
        error: errorObject(
          'option_not_found',
          'No select option matched the requested value.',
          'inspect'
        ),
        warnings: [],
      }
    }
    const matched = new Set(selected)
    for (const option of available) option.selected = matched.has(option)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return {
      ok: true,
      warnings: [warning('synthetic_event', 'Select was changed with DOM synthetic events.')],
    }
  }

  function setChecked(element, options, approvedTargetIsCurrent) {
    const desired = options.checked !== undefined ? Boolean(options.checked) : true
    if (element.checked !== desired) {
      element.focus?.({ preventScroll: true })
      if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
      element.click()
    }
    if (element.checked !== desired) {
      return {
        ok: false,
        error: errorObject(
          'value_rejected',
          'Checked state did not change as requested.',
          'inspect'
        ),
        warnings: [],
      }
    }
    return {
      ok: true,
      warnings: [
        warning('synthetic_event', 'Checked state was changed with DOM synthetic events.'),
      ],
    }
  }

  function scrollSmart(element, options) {
    const direction = String(options.direction || 'down')
    const amount = Math.max(1, Number(options.amount || 600))
    const axis = direction === 'left' || direction === 'right' ? 'x' : 'y'
    const sign = direction === 'up' || direction === 'left' ? -1 : 1
    const container = nearestScrollContainer(element, axis) || document.scrollingElement
    if (!container) {
      return {
        ok: false,
        error: errorObject(
          'scroll_container_not_found',
          'No scrollable container is available.',
          'inspect'
        ),
        warnings: [],
      }
    }
    const before = scrollStateFor(container)
    const horizontal = axis === 'x'
    const position = horizontal ? 'left' : 'top'
    container.scrollBy({ [position]: sign * amount, behavior: 'instant' })
    const after = scrollStateFor(container)
    const limit = horizontal ? after.scrollWidth - after.width : after.scrollHeight - after.height
    const atBoundary = sign < 0 ? after[position] <= 0 : after[position] >= limit
    if (!atBoundary && before[position] === after[position]) {
      return {
        ok: false,
        error: errorObject('scroll_not_possible', 'Scroll position did not change.', 'inspect'),
        warnings: scrollWarnings(container, before, after),
      }
    }
    return {
      ok: true,
      warnings: scrollWarnings(container, before, after),
    }
  }

  function resolveTextEdit(surface) {
    let input = surface
    if (surface.isContentEditable) {
      input = surface.closest('[contenteditable]') || surface
      const doc = domOwnerDocument(input)
      const scrollport = nearestScrollContainer(input)
      return {
        input,
        surface: scrollport === (doc.scrollingElement || doc.documentElement) ? input : scrollport,
      }
    }

    if (surface.matches?.('div, [role="textbox"]')) {
      const fields = surface.querySelectorAll(
        ':scope > :is(input, textarea, [contenteditable]), :scope > * > [contenteditable]'
      )
      if (fields.length !== 1) return null
      input = fields[0]
      if (input.isContentEditable) return { input, surface }
    }

    // A visual editor can delegate keyboard input to a transparent textarea.
    const parent = domParentElement(input)
    if (domTagName(input) !== 'textarea' || !parent?.matches('div, [role="textbox"]')) {
      return null
    }
    const style = domOwnerDocument(input).defaultView.getComputedStyle(input)
    return !domHasAttribute(input, 'hidden') &&
      style.display !== 'none' &&
      style.visibility === 'visible' &&
      style.opacity === '0'
      ? { input, surface: parent }
      : null
  }

  function writeEditorText(element, text, replace, approvedTargetIsCurrent) {
    const doc = domOwnerDocument(element)
    const view = doc.defaultView
    const rejected = {
      ok: false,
      error: errorObject('value_rejected', 'The editor did not handle the text edit.', 'inspect'),
      warnings: [],
    }
    // A background guest can have an active element without matching :focus.
    const isActive = () => element.getRootNode().activeElement === element
    element.focus()
    if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
    if (!isActive()) return rejected

    if (replace) {
      const modifier = /Mac|iPhone|iPad/.test(view.navigator.platform) ? 'Meta' : 'Control'
      if (!dispatchEditorKey(element, modifier + '+a', 65)) {
        if (!element.isContentEditable) return rejected
        const selection = view.getSelection()
        if (!selection) return rejected
        selection.selectAllChildren(element)
      }
    }

    if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
    if (!isActive()) return rejected
    if (!text && !replace) return { ok: true, warnings: [] }

    if (text) {
      const clipboardData = new view.DataTransfer()
      clipboardData.setData('text/plain', text)
      const paste = new view.ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData,
      })
      if (!element.dispatchEvent(paste)) return { ok: true, warnings: [] }
    } else if (dispatchEditorKey(element, 'Backspace', 8)) {
      return { ok: true, warnings: [] }
    }

    if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
    if (!element.isContentEditable || !isActive()) return rejected
    const inserted = text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete')
    return inserted ? { ok: true, warnings: [] } : rejected
  }

  function dispatchEditorKey(element, key, keyCode) {
    const view = domOwnerDocument(element).defaultView
    const init = { ...keyboardEventInit(key), keyCode }
    const handled = !element.dispatchEvent(new view.KeyboardEvent('keydown', init))
    element.dispatchEvent(new view.KeyboardEvent('keyup', init))
    return handled
  }

  function writeText(element, text, replace, approvedTargetIsCurrent) {
    element.focus()
    if (!approvedTargetIsCurrent()) return approvalTargetChangedResult()
    const oldValue = String(element.value || '')
    const nextValue = replace ? String(text) : `${oldValue}${text}`
    setNativeValue(element, nextValue)
    element.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: replace ? 'insertReplacementText' : 'insertText',
        data: String(text),
      })
    )
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: replace ? 'insertReplacementText' : 'insertText',
        data: String(text),
      })
    )
    const actualValue = String(element.value || '')
    if (actualValue === oldValue && nextValue !== oldValue) {
      return {
        ok: false,
        error: errorObject('value_rejected', 'Element value did not change.', 'inspect'),
        warnings: [],
      }
    }
    const actionWarnings =
      actualValue !== nextValue
        ? [warning('value_formatted', 'Element value was changed by page logic after input.')]
        : []
    return { ok: true, warnings: actionWarnings }
  }

  function setNativeValue(element, value) {
    const view = domOwnerDocument(element).defaultView
    const prototype =
      domTagName(element) === 'textarea'
        ? view.HTMLTextAreaElement.prototype
        : domTagName(element) === 'select'
          ? view.HTMLSelectElement.prototype
          : view.HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (setter) setter.call(element, value)
    else element.value = value
  }

  function observePage(element) {
    const doc = domOwnerDocument(element) || document
    const active = doc.activeElement
    const bodyTextHash = hashText(doc.body?.innerText || '')
    const pageBodyTextHash =
      doc === document ? bodyTextHash : hashText(document.body?.innerText || '')
    return {
      url: location.href,
      title: doc.title || '',
      readyState: doc.readyState,
      documentToken: documentTokenFor(doc),
      domRevision: Number(agent.domRevision || 0),
      viewportRevision: Number(agent.viewportRevision || 0),
      bodyTextHash,
      pageBodyTextHash,
      focused: active ? summarizeElement(active) : undefined,
      targetValue: element && element.isConnected ? valueFor(element) : undefined,
      targetChecked:
        element && element.isConnected && 'checked' in element
          ? Boolean(element.checked)
          : undefined,
      targetSelectedText:
        element &&
        element.isConnected &&
        inputType(element) !== 'password' &&
        'selectionStart' in element &&
        'selectionEnd' in element
          ? String(element.value || '').slice(
              element.selectionStart || 0,
              element.selectionEnd || 0
            )
          : undefined,
      targetStillConnected: Boolean(element?.isConnected),
      targetRect: element && element.isConnected ? rectFor(element) : undefined,
      dialogCount: visibleDialogCount(doc),
    }
  }

  function effectFor(before, after) {
    return {
      urlChanged: before.url !== after.url,
      titleChanged: before.title !== after.title,
      domChanged:
        before.domRevision !== after.domRevision ||
        before.bodyTextHash !== after.bodyTextHash ||
        before.pageBodyTextHash !== after.pageBodyTextHash,
      focusChanged:
        JSON.stringify(before.focused || null) !== JSON.stringify(after.focused || null),
      valueChanged: before.targetValue !== after.targetValue,
      checkedChanged: before.targetChecked !== after.targetChecked,
      selectedChanged: before.targetSelectedText !== after.targetSelectedText,
      targetDetached: before.targetStillConnected && !after.targetStillConnected,
      navigationLikely:
        before.url !== after.url ||
        before.documentToken !== after.documentToken ||
        (!after.targetStillConnected && (before.url !== after.url || before.title !== after.title)),
      dialogLikely: after.dialogCount > before.dialogCount,
    }
  }

  function hasObservableEffect(effect) {
    return Object.values(effect).some(Boolean)
  }

  function emptyEffect() {
    return {
      urlChanged: false,
      titleChanged: false,
      domChanged: false,
      focusChanged: false,
      targetDetached: false,
      navigationLikely: false,
      dialogLikely: false,
    }
  }

  function failure(actionName, result, start, actionWarnings, target, before) {
    const targetSummary = { ...(target?.summary || {}), ...(result?.summary || {}) }
    const beforeObservation = before || observePage(target?.element || null)
    return {
      ok: false,
      action: actionName,
      backend: 'wkwebview-js',
      executionKind: 'synthetic-event',
      synthetic: true,
      target: targetSummary,
      before: beforeObservation,
      after: observePage(target?.element || null),
      effect: emptyEffect(),
      elapsedMs: elapsed(start),
      warnings: actionWarnings,
      diagnostics: requestDiagnostics(),
      error:
        result.error || errorObject(result.errorCode, result.message, result.suggestedNextAction),
    }
  }

  function approvalRequired(
    actionName,
    risk,
    start,
    actionWarnings,
    target,
    before,
    preflight,
    requested,
    surface
  ) {
    const targetSummary = {
      ...(target?.summary || {}),
      ...(preflight?.summary || {}),
    }
    const beforeObservation = before || observePage(target?.element || null)
    const targetDocument = domOwnerDocument(target.element)
    return {
      ok: false,
      action: actionName,
      backend: 'wkwebview-js',
      executionKind: 'synthetic-event',
      synthetic: true,
      target: targetSummary,
      before: beforeObservation,
      after: observePage(target?.element || null),
      effect: emptyEffect(),
      elapsedMs: elapsed(start),
      warnings: actionWarnings,
      approval: {
        risk: risk.risk,
        actionKind: actionName,
        reason: risk.reason,
        pageUrl: targetDocument.location?.href || location.href,
        pageTitle: targetDocument.title || '',
        target: {
          role: targetSummary.role,
          name: targetSummary.name,
          index: targetSummary.index,
          ref: targetSummary.ref,
          ...(input.options?.expect === 'dialog' && input.options.accept === true
            ? {
                dialogText: String(input.options.dialogText ?? '').slice(0, 1024),
                ...(typeof input.options.promptText === 'string'
                  ? { promptText: input.options.promptText.slice(0, 1024) }
                  : {}),
              }
            : {}),
        },
      },
      ...(input.captureDomApproval
        ? { approvalTarget: approvalTargetSnapshot(requested, target.element, surface) }
        : {}),
      error: errorObject('approval_required', risk.reason, 'ask_user_to_confirm'),
    }
  }

  function classifyActionRisk(actionName, element, text, summary) {
    if (input.options?.riskApproved) return { risk: 'low' }
    if (input.options?.expect === 'dialog' && input.options.accept === true) {
      return {
        risk: 'high',
        reason:
          'Accept the matching page dialog after clicking? ' +
          String(input.options.dialogText ?? '').slice(0, 1024),
      }
    }
    if (input.options?.requireApproval)
      return { risk: 'high', reason: 'This website requires confirmation before interacting.' }
    if (!['click', 'fill', 'type', 'select', 'setChecked'].includes(actionName)) {
      return { risk: 'low' }
    }
    const role = inferRole(element)
    const name = accessibleName(element, role)
    const combined = [
      actionName,
      role,
      name,
      domAttribute(element, 'type'),
      domAttribute(element, 'aria-label'),
      domAttribute(element, 'title'),
      domAttribute(element, 'href'),
      domAttribute(element.closest?.('form'), 'action'),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()

    if ((actionName === 'type' || actionName === 'fill') && isSensitiveInput(element, text)) {
      return {
        risk: 'high',
        reason: 'AI is about to enter sensitive credentials or verification text.',
      }
    }
    if (
      actionName === 'click' &&
      /(delete|remove|destroy|authorize|auth|pay|payment|purchase|checkout|order|transfer|删除|移除|授权|支付|购买|下单|转账)/i.test(
        combined
      )
    ) {
      return {
        risk: 'high',
        reason: `AI wants to click "${trimText(summary?.name || name || role, 80)}".`,
      }
    }
    if (
      actionName === 'click' &&
      /(submit|send|post|confirm|提交|发送|发布|确认)/i.test(combined) &&
      !isSearchLikeSubmission(element, combined)
    ) {
      return {
        risk: 'high',
        reason: `AI wants to click "${trimText(summary?.name || name || role, 80)}".`,
      }
    }
    if (
      ['fill', 'type', 'select', 'setChecked'].includes(actionName) &&
      /(password|otp|totp|verification|verify|code|secret|token|密码|验证码|口令|密钥)/i.test(
        combined
      )
    ) {
      return {
        risk: 'high',
        reason: 'AI is about to change a sensitive form field.',
      }
    }
    return { risk: 'low' }
  }

  function isSearchLikeSubmission(element, combined) {
    const form = element.closest?.('form')
    const formText = [
      domAttribute(form, 'role'),
      domAttribute(form, 'aria-label'),
      domAttribute(form, 'action'),
      domAttribute(form, 'name'),
      form?.id,
      form?.className,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    const hasSearchField = Boolean(
      form?.querySelector?.(
        'input[type="search"], input[name="q"], input[name="wd"], input[name="query"], input[name="keyword"], input[id="kw"], textarea[name="q"]'
      )
    )
    const labelLooksLikeSearch = /(search|query|百度一下|搜索|搜一下|检索)/i.test(
      `${combined} ${formText}`
    )
    return hasSearchField || labelLooksLikeSearch
  }

  function isSensitiveInput(element, text) {
    if (!['input', 'textarea'].includes(domTagName(element))) {
      return false
    }
    const type = inputType(element)
    const descriptor = [
      type,
      element.name,
      element.id,
      element.autocomplete,
      element.placeholder,
      domAttribute(element, 'aria-label'),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    if (type === 'password') return true
    if (/(otp|totp|verification|verify|code|secret|token|验证码|口令|密钥)/i.test(descriptor)) {
      return true
    }
    return /^\d{4,8}$/.test(String(text || '').trim()) && /code|验证码|otp|totp/i.test(descriptor)
  }

  function errorResult(code, message, suggestedNextAction) {
    return {
      ok: false,
      errorCode: code,
      message,
      suggestedNextAction,
      error: errorObject(code, message, suggestedNextAction),
      warnings: [],
    }
  }

  function errorObject(code, message, suggestedNextAction) {
    return {
      code,
      message,
      recoverable: !['unsupported_file_input', 'requires_trusted_input'].includes(code),
      category: errorCategory(code),
      suggestedNextAction: suggestedNextAction || 'inspect',
    }
  }

  function requestDiagnostics() {
    const browserAgent = window.__WEWORK_BROWSER_AGENT__ || {}
    const latestRegistry = Array.isArray(browserAgent.inspectRegistries)
      ? browserAgent.inspectRegistries[0]
      : null
    const index = input.index ?? undefined
    return {
      request: {
        action,
        selector: input.selector || undefined,
        role: input.role || undefined,
        name: input.name || undefined,
        exact: input.exact === true ? true : undefined,
        index,
        ref: input.ref || undefined,
        inspectId: input.inspectId || undefined,
        x: input.x ?? undefined,
        y: input.y ?? undefined,
      },
      latestInspectId: browserAgent.latestInspectId || null,
      availableInspectIds: Array.isArray(browserAgent.inspectRegistries)
        ? browserAgent.inspectRegistries.map(registry => registry.inspectId)
        : [],
      latestIndexRef:
        index === undefined ? null : (latestRegistry?.indexToRef?.[String(index)] ?? null),
      latestIndexNode:
        index === undefined ? null : (latestRegistry?.indexNodes?.[String(index)] ?? null),
    }
  }

  function errorCategory(code) {
    if (
      [
        'element_not_found',
        'element_not_actionable',
        'ambiguous_target',
        'target_stale',
        'stale_ref',
        'stale_inspect',
        'selector_invalid',
      ].includes(code)
    ) {
      return 'target'
    }
    if (
      [
        'element_not_visible',
        'element_occluded',
        'surface_occluded',
        'coordinate_out_of_viewport',
      ].includes(code)
    ) {
      return 'visibility'
    }
    if (
      [
        'element_not_editable',
        'value_rejected',
        'unsupported_file_input',
        'unsupported_select_target',
        'option_not_found',
        'unsupported_key',
      ].includes(code)
    ) {
      return 'input'
    }
    if (['requires_trusted_input', 'unsupported_browser_capability'].includes(code)) {
      return 'capability'
    }
    if (['approval_required', 'approval_rejected', 'approval_expired'].includes(code)) {
      return 'approval'
    }
    if (['operation_timed_out', 'wait_timeout'].includes(code)) return 'timeout'
    return 'unknown'
  }

  function isEditable(element) {
    if (!element) return false
    if (element.isContentEditable) return true
    if (!isValueElement(element)) return false
    if (element.disabled || element.readOnly) return false
    return !['button', 'checkbox', 'file', 'hidden', 'image', 'radio', 'reset', 'submit'].includes(
      inputType(element)
    )
  }

  function isValueElement(element) {
    return ['input', 'textarea'].includes(domTagName(element))
  }

  function isClickActionable(element) {
    const role = inferRole(element)
    if (
      [
        'button',
        'link',
        'checkbox',
        'radio',
        'switch',
        'combobox',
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
    const style = domOwnerDocument(element).defaultView.getComputedStyle(element)
    return Boolean(element.onclick || element.tabIndex >= 0 || style.cursor === 'pointer')
  }

  function closestActionable(element) {
    let current = element
    const visited = new Set()
    while (current && !visited.has(current)) {
      visited.add(current)
      if (isClickActionable(current) || isEditable(current)) return current
      current = visibilityParent(current)
    }
    return null
  }

  function nearestScrollContainer(element, axis = 'y') {
    const doc = domOwnerDocument(element) || document
    let current = element
    while (current && current !== doc.documentElement) {
      if (isScrollable(current, axis)) return current
      current = domParentElement(current) || visibilityShadowHost(domParentNode(current))
    }
    return doc.scrollingElement || doc.documentElement
  }

  function deepestElementFromPoint(doc, x, y, depth = 0) {
    if (!doc || depth > 20) return null
    const element = deepestElementInDocument(doc, x, y)
    if (domTagName(element) === 'iframe') {
      const childPoint = pointInFrameContent(element, x, y)
      const childDoc = safeContentDocument(element)
      if (childPoint && childDoc) {
        const nested = deepestElementFromPoint(childDoc, childPoint.x, childPoint.y, depth + 1)
        if (nested) return nested
      }
    }
    return element
  }

  function deepestElementInDocument(doc, x, y) {
    let element = doc.elementFromPoint(x, y)
    let shadow
    while ((shadow = domShadowRoot(element))) {
      const nested = shadow.elementFromPoint(x, y)
      if (!nested || nested === element) break
      element = nested
    }
    return element
  }

  function isScrollable(element, axis) {
    const doc = domOwnerDocument(element)
    if (!element || element === doc?.body || element === doc?.documentElement) return false
    const style = doc.defaultView.getComputedStyle(element)
    const overflow = axis === 'x' ? style.overflowX : style.overflowY
    const canOverflow = /(auto|scroll|overlay)/.test(overflow)
    const hasRoom =
      axis === 'x'
        ? element.scrollWidth > element.clientWidth + 1
        : element.scrollHeight > element.clientHeight + 1
    return canOverflow && hasRoom
  }

  function scrollStateFor(element) {
    const doc = domOwnerDocument(element) || document
    return {
      tagName: domTagName(element) || 'document',
      id: element?.id || undefined,
      top: round(element?.scrollTop || 0),
      left: round(element?.scrollLeft || 0),
      height: round(element?.clientHeight || window.innerHeight),
      width: round(element?.clientWidth || window.innerWidth),
      scrollHeight: round(element?.scrollHeight || doc.documentElement.scrollHeight),
      scrollWidth: round(element?.scrollWidth || doc.documentElement.scrollWidth),
    }
  }

  function scrollWarnings(container, before, after) {
    const result = []
    const doc = domOwnerDocument(container) || document
    if (container === doc.scrollingElement || container === doc.documentElement) {
      result.push(warning('body_scroll_fallback', 'Scroll used the document scrolling element.'))
    } else {
      result.push(warning('nested_scroll_container_selected', 'Scroll used a nested container.'))
    }
    if (
      (before.top === after.top && before.left === after.left) ||
      after.top <= 0 ||
      after.left <= 0 ||
      after.top + after.height >= after.scrollHeight ||
      after.left + after.width >= after.scrollWidth
    ) {
      result.push(warning('scroll_delta_clamped', 'Scroll delta was clamped by container bounds.'))
    }
    if (looksVirtualized(container)) {
      result.push(
        warning(
          'virtualized_list_may_rerender',
          'Scrollable container may rerender visible items; inspect again before acting.'
        )
      )
    }
    return result
  }

  function looksVirtualized(element) {
    if (!element) return false
    const marker = `${element.id || ''} ${element.className || ''}`.toLowerCase()
    if (/virtual|infinite|react-window|virtualized/.test(marker)) return true
    if (domAttribute(element, 'aria-rowcount')) return true
    const children = Array.from(domChildren(element))
    return (
      element.scrollHeight > element.clientHeight * 4 &&
      children.length > 0 &&
      children.length < 40 &&
      children.some(child =>
        /translate(?:3d|y)?\(/i.test(
          domOwnerDocument(child).defaultView.getComputedStyle(child).transform || ''
        )
      )
    )
  }

  function isCheckable(element) {
    return (
      domTagName(element) === 'input' &&
      ['checkbox', 'radio'].includes((domAttribute(element, 'type') || '').toLowerCase())
    )
  }

  function normalizeKey(value) {
    return String(value || '').trim()
  }

  function keyboardEventInit(keyText) {
    const parts = keyText.split('+').filter(Boolean)
    const key = parts.pop() || keyText
    return {
      key: normalizedKeyName(key),
      bubbles: true,
      cancelable: true,
      composed: true,
      metaKey: parts.includes('Meta') || parts.includes('Cmd') || parts.includes('Command'),
      ctrlKey: parts.includes('Control') || parts.includes('Ctrl'),
      shiftKey: parts.includes('Shift'),
      altKey: parts.includes('Alt') || parts.includes('Option'),
    }
  }

  function normalizedKeyName(key) {
    const aliases = {
      Space: ' ',
      Esc: 'Escape',
      Return: 'Enter',
      Del: 'Delete',
      Cmd: 'Meta',
    }
    return aliases[key] || key
  }

  function visibilityFor(element, geometry, clip) {
    const blocker = elementVisibilityBlocker(element, geometry.rect)
    const visible = !blocker
    const rect = geometry.viewportRect
    const inViewport =
      rect.x + rect.width >= 0 &&
      rect.y + rect.height >= 0 &&
      rect.x <= window.innerWidth &&
      rect.y <= window.innerHeight
    const hitTest = hitTestTarget(element, clip ? geometry.rect : undefined)
    const occluded = visible && inViewport && !hitTest.ok
    return {
      visible,
      blocker,
      inViewport,
      occluded,
      occlusionStage: occluded ? hitTest.stage : undefined,
    }
  }

  function hitTestTarget(element, rect = domRect(element)) {
    const doc = domOwnerDocument(element)
    if (rect.width <= 0 || rect.height <= 0) {
      return { ok: false, stage: 'target' }
    }
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    const targetHit = deepestElementInDocument(doc, x, y)
    if (!isHitAccepted(element, targetHit)) {
      return { ok: false, stage: 'target', hit: summarizeElement(targetHit) }
    }
    const frames = frameChainFor(element)
    let point = { x, y }
    for (let index = frames.length - 1; index >= 0; index--) {
      const frame = frames[index]
      point = pointInParentFrame(frame, point)
      const frameHit = deepestElementInDocument(domOwnerDocument(frame), point.x, point.y)
      if (!isHitAccepted(frame, frameHit)) {
        return {
          ok: false,
          stage: 'ancestor_frame',
          frame: summarizeElement(frame),
          hit: summarizeElement(frameHit),
        }
      }
    }
    return { ok: true, stage: 'none' }
  }

  function rectFor(element) {
    const rect = domRect(element)
    return {
      x: round(rect.x),
      y: round(rect.y),
      width: round(rect.width),
      height: round(rect.height),
    }
  }

  function geometryFor(element, clip) {
    const bounds = domRect(element)
    const x = clip ? Math.max(bounds.x, clip.x) : bounds.x
    const y = clip ? Math.max(bounds.y, clip.y) : bounds.y
    const localRect = clip
      ? {
          x,
          y,
          width: Math.max(0, Math.min(bounds.x + bounds.width, clip.x + clip.width) - x),
          height: Math.max(0, Math.min(bounds.y + bounds.height, clip.y + clip.height) - y),
        }
      : bounds
    const frames = frameChainFor(element)
    const framePath = []
    let originX = 0
    let originY = 0
    let scaleX = 1
    let scaleY = 1
    let approximate = false
    for (const frame of frames) {
      const frameRect = domRect(frame)
      const metrics = frameContentMetrics(frame, frameRect)
      approximate = approximate || !isAxisAlignedTransform(frame)
      framePath.push({
        id: frame.id || undefined,
        name: frame.title || domAttribute(frame, 'aria-label') || undefined,
        rect: {
          x: round(frameRect.x),
          y: round(frameRect.y),
          width: round(frameRect.width),
          height: round(frameRect.height),
        },
        scaleX: round(metrics.scaleX),
        scaleY: round(metrics.scaleY),
      })
      originX += scaleX * (frameRect.x + metrics.left * metrics.scaleX)
      originY += scaleY * (frameRect.y + metrics.top * metrics.scaleY)
      scaleX *= metrics.scaleX
      scaleY *= metrics.scaleY
    }
    return {
      rect: {
        x: round(localRect.x),
        y: round(localRect.y),
        width: round(localRect.width),
        height: round(localRect.height),
      },
      viewportRect: {
        x: round(originX + scaleX * localRect.x),
        y: round(originY + scaleY * localRect.y),
        width: round(localRect.width * scaleX),
        height: round(localRect.height * scaleY),
      },
      scaleX,
      scaleY,
      framePath,
      approximate,
    }
  }

  function viewportRectFor(element) {
    return geometryFor(element).viewportRect
  }

  function frameChainFor(element) {
    const frames = []
    let doc = domOwnerDocument(element)
    for (let depth = 0; doc && depth < 20; depth++) {
      const frame = safeFrameElement(doc.defaultView)
      if (!frame) break
      frames.unshift(frame)
      doc = domOwnerDocument(frame)
    }
    return frames
  }

  function pointInFrameContent(frame, x, y) {
    const rect = domRect(frame)
    const metrics = frameContentMetrics(frame, rect)
    const localX = (x - rect.x) / metrics.scaleX - metrics.left
    const localY = (y - rect.y) / metrics.scaleY - metrics.top
    if (localX < 0 || localY < 0 || localX > metrics.width || localY > metrics.height) {
      return null
    }
    return { x: localX, y: localY }
  }

  function pointInParentFrame(frame, point) {
    const rect = domRect(frame)
    const metrics = frameContentMetrics(frame, rect)
    return {
      x: rect.x + metrics.scaleX * (metrics.left + point.x),
      y: rect.y + metrics.scaleY * (metrics.top + point.y),
    }
  }

  function safeFrameElement(view) {
    try {
      return view?.frameElement || null
    } catch {
      return null
    }
  }

  function safeContentDocument(frame) {
    try {
      return frame.contentDocument || null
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

  function isHitAccepted(element, hit) {
    if (!hit) return false
    if (hit === element || element.contains(hit)) return true
    if (domTagName(hit) === 'label' && hit.control === element) return true
    if (domTagName(element) === 'label' && element.contains(hit)) return true
    const root = hit.getRootNode?.()
    return Boolean(root?.host && (root.host === element || element.contains(root.host)))
  }

  function summarizeElement(element) {
    if (!element) return undefined
    const role = inferRole(element)
    return {
      role,
      name: trimText(accessibleName(element, role), 120),
      tagName: domTagName(element) || '',
      inputType: inputType(element) || undefined,
    }
  }

  function statesFor(element) {
    const states = []
    if (element.disabled || element.closest?.('fieldset[disabled]')) states.push('disabled')
    if (element.readOnly) states.push('readonly')
    if (domAttribute(element, 'aria-disabled') === 'true') states.push('aria-disabled')
    if (element.checked) states.push('checked')
    if (element.selected) states.push('selected')
    if (domOwnerDocument(element).activeElement === element) states.push('focused')
    return states
  }

  function inferRole(element) {
    const explicit = domAttribute(element, 'role')
    if (explicit) return explicit.trim().split(/\s+/)[0]
    const tag = domTagName(element)
    const type = inputType(element)
    if (
      tag === 'a' &&
      (domHasAttribute(element, 'href') || domHasAttribute(element, 'xlink:href'))
    ) {
      return 'link'
    }
    if (tag === 'button') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return 'combobox'
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'search' && !domHasAttribute(element, 'list')) return 'searchbox'
      return 'textbox'
    }
    if (element.isContentEditable) return 'textbox'
    if (element.onclick || element.tabIndex >= 0) return 'button'
    return 'generic'
  }

  function isSemanticSkipTag(tag) {
    return (
      tag === 'script' ||
      tag === 'style' ||
      tag === 'noscript' ||
      tag === 'template' ||
      tag === 'head' ||
      tag === 'meta' ||
      tag === 'link' ||
      tag === 'defs'
    )
  }

  function matchesSemanticRole(actualRole, wantedRole) {
    const actual = actualRole.toLowerCase()
    if (actual === wantedRole) return true
    if (wantedRole === 'textbox' && actual === 'searchbox') return true
    return false
  }

  function isActionSuitableForSemantic(element, role) {
    if (action === 'fill' || action === 'type') return isEditable(element)
    if (action === 'select') {
      return domTagName(element) === 'select' || role === 'combobox'
    }
    if (action === 'setChecked') {
      return (
        ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role) ||
        domTagName(element) === 'input'
      )
    }
    return isClickActionable(element) || isEditable(element)
  }

  function semanticNameScore(candidateName, wantedNameLower, exact, hasWantedName) {
    if (!hasWantedName) return 0
    const normalized = candidateName.toLowerCase()
    if (normalized === wantedNameLower) return 0
    if (exact) return -1
    if (!wantedNameLower) return 0
    if (!normalized) return -1
    if (normalized.startsWith(wantedNameLower)) return 1
    if (normalized.includes(wantedNameLower)) return 2
    return -1
  }

  function isBetterSemanticCandidate(candidate, best) {
    if (!best) return true
    if (candidate.tier !== best.tier) return candidate.tier < best.tier
    const prioritizeActionable = action === 'fill' || action === 'type'
    if (prioritizeActionable && candidate.nonActionable !== best.nonActionable) {
      return candidate.nonActionable < best.nonActionable
    }
    if (candidate.offscreen !== best.offscreen) return candidate.offscreen < best.offscreen
    if (!prioritizeActionable && candidate.nonActionable !== best.nonActionable) {
      return candidate.nonActionable < best.nonActionable
    }
    if (best.element.contains?.(candidate.element) && best.element !== candidate.element) {
      return true
    }
    return candidate.nameLength < best.nameLength
  }

  function sameSemanticRank(candidate, best) {
    return (
      candidate.tier === best.tier &&
      candidate.offscreen === best.offscreen &&
      candidate.nonActionable === best.nonActionable
    )
  }

  function isInViewportWithFrameClipping(node, localRect) {
    if (domOwnerDocument(node) === document) {
      return (
        localRect.x + localRect.width >= 0 &&
        localRect.y + localRect.height >= 0 &&
        localRect.x <= window.innerWidth &&
        localRect.y <= window.innerHeight
      )
    }
    let left = localRect.x
    let top = localRect.y
    let right = localRect.x + localRect.width
    let bottom = localRect.y + localRect.height
    const frames = frameChainFor(node)
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const frame = frames[i]
      const frameRect = domRect(frame)
      const metrics = frameContentMetrics(frame, frameRect)
      const contentWidth = metrics.width
      const contentHeight = metrics.height
      if (contentWidth <= 0 || contentHeight <= 0) return false
      left = Math.max(left, 0)
      top = Math.max(top, 0)
      right = Math.min(right, contentWidth)
      bottom = Math.min(bottom, contentHeight)
      if (right < left || bottom < top) return false
      left = frameRect.x + metrics.scaleX * (metrics.left + left)
      top = frameRect.y + metrics.scaleY * (metrics.top + top)
      right = frameRect.x + metrics.scaleX * (metrics.left + right)
      bottom = frameRect.y + metrics.scaleY * (metrics.top + bottom)
    }
    return right >= 0 && bottom >= 0 && left <= window.innerWidth && top <= window.innerHeight
  }

  // A locator can match both a container and many of its descendants. Search
  // each subtree once, preserving DOM order even for deeply nested matches.
  function locatorRoots(roots) {
    if (roots.length < 2) return roots
    const candidates = new Set(roots)
    const covered = new Map()
    return roots.filter(root => {
      const path = []
      let node = domParentElement(root) || visibilityShadowHost(domParentNode(root))
      while (node && !candidates.has(node) && !covered.has(node)) {
        path.push(node)
        node = domParentElement(node) || visibilityShadowHost(domParentNode(node))
      }
      const nested = !!node && (candidates.has(node) || covered.get(node))
      for (const ancestor of path) covered.set(ancestor, nested)
      return !nested
    })
  }

  // Native selectors don't pierce shadow DOM. Index open hosts once per light
  // tree for this resolution, then use document order for each narrower scope.
  function nestedShadows(root, index) {
    const scope = domNodeType(root) === 1 ? root.getRootNode() : root
    if (!index.has(scope)) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT)
      const hosts = []
      for (let element = walker.nextNode(); element; element = walker.nextNode()) {
        if (domShadowRoot(element)) hosts.push(element)
      }
      index.set(scope, hosts)
    }
    const hosts = index.get(scope)
    if (scope === root) return hosts
    let low = 0,
      high = hosts.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (root.compareDocumentPosition(hosts[mid]) & Node.DOCUMENT_POSITION_PRECEDING) low = mid + 1
      else high = mid
    }
    let end = low
    while (end < hosts.length && root.contains(hosts[end])) end++
    return hosts.slice(low, end)
  }

  function resolveChain(steps) {
    if (!Array.isArray(steps) || !steps.length || steps.length > 12) {
      return errorResult('invalid_locator', 'Use between one and twelve locator steps.', 'inspect')
    }
    let roots = [document]
    const shadowIndex = new WeakMap()
    const identities = []
    const cache = createAncestorVisibilityCache()
    for (const step of steps) {
      if (!step || typeof step !== 'object')
        return errorResult('invalid_locator', 'Invalid locator step.', 'inspect')
      const matches = new Set()
      const selector = step.frame || step.selector || (step.testId ? '[data-testid]' : '*')
      const pending = selector.includes(':scope') ? [...roots] : locatorRoots(roots)
      const visited = new Set()
      try {
        for (let i = 0; i < pending.length; i++) {
          const root = pending[i]
          if (visited.has(root)) continue
          visited.add(root)
          for (const host of nestedShadows(root, shadowIndex)) pending.push(domShadowRoot(host))
          for (const el of root.querySelectorAll(selector)) {
            if (step.testId && domAttribute(el, 'data-testid') !== step.testId) continue
            if (step.role && !matchesSemanticRole(inferRole(el), step.role)) continue
            if (
              step.name &&
              semanticNameScore(
                normalizeWhitespace(accessibleName(el, inferRole(el))),
                String(step.name).toLowerCase(),
                step.exact === true,
                true
              ) < 0
            )
              continue
            if (step.has && !el.querySelector(step.has)) continue
            if (step.hasText || step.hasNotText) {
              const text = normalizeWhitespace(domInnerText(el) || domTextContent(el) || '')
              if (step.hasText && !text.includes(step.hasText)) continue
              if (step.hasNotText && text.includes(step.hasNotText)) continue
            }
            if (step.visible === true && elementVisibilityBlocker(el, domRect(el), null, cache))
              continue
            matches.add(el)
          }
        }
      } catch {
        return errorResult(
          'invalid_locator',
          'Invalid selector or inaccessible document.',
          'inspect'
        )
      }
      const all = [...matches]
      const selected = Number.isInteger(step.nth) ? [all.at(step.nth)].filter(Boolean) : all
      if (selected.length === 1) {
        const element = selected[0]
        agent.locatorElements ??= new WeakMap()
        agent.locatorSequence ??= 0
        if (!agent.locatorElements.has(element))
          agent.locatorElements.set(element, ++agent.locatorSequence)
        identities.push(agent.locatorElements.get(element))
      }
      if (step.frame) {
        if (selected.length !== 1)
          return errorResult('frame_ambiguous', 'Expected a single frame.', 'inspect')
        let frame
        try {
          frame = selected[0].contentDocument
        } catch {
          /* Cross-origin document. */
        }
        if (!frame)
          return errorResult(
            'frame_inaccessible',
            'Frame is cross-origin or unavailable.',
            'inspect'
          )
        roots = [frame]
      } else {
        roots = selected
      }
    }
    const locatorIdentity = identities.join('.')
    if (action === 'locate')
      return {
        ok: true,
        result: {
          ok: true,
          kind: 'browser.locator',
          count: roots.length,
          locatorIdentity,
          matches: roots
            .slice(0, 25)
            .filter(node => node.nodeType === 1)
            .map(el => ({
              role: inferRole(el),
              name: normalizeWhitespace(accessibleName(el, inferRole(el))).slice(0, 120),
            })),
        },
      }
    if (input.options.locatorIdentity && input.options.locatorIdentity !== locatorIdentity) {
      return errorResult(
        'stale_ref',
        'The row or target changed. Resolve the locator again.',
        'inspect'
      )
    }
    if (roots.length !== 1 || roots[0].nodeType !== 1)
      return errorResult(
        roots.length ? 'ambiguous_locator' : 'element_not_found',
        'Expected one matching element, found ' + roots.length + '.',
        'inspect'
      )
    const element = roots[0]
    return {
      ok: true,
      element,
      summary: {
        locatorIdentity,
        role: inferRole(element),
        name: accessibleName(element, inferRole(element)),
      },
    }
  }

  function resolveSemanticTarget(wantedRoleRaw, wantedName, exact, hasWantedName) {
    const wantedRole = wantedRoleRaw.toLowerCase()
    const wantedNameLower = wantedName.toLowerCase()
    const stack = [document.body || document.documentElement].filter(Boolean)
    let best = null
    let bestTieCount = 0
    let tiedNames = []
    let hiddenMatches = 0
    let firstVisibilityBlocker = null
    const ancestorCache = createAncestorVisibilityCache()

    while (stack.length > 0) {
      const node = stack.pop()
      if (!isVisibilityElement(node)) continue
      const tag = domTagName(node) || ''
      if (isSemanticSkipTag(tag)) continue

      const shadowChildren = domShadowRoot(node)?.children
      if (shadowChildren) {
        for (let i = shadowChildren.length - 1; i >= 0; i -= 1) {
          stack.push(shadowChildren[i])
        }
      }
      if (tag === 'iframe' || tag === 'frame') {
        try {
          const frameRoot = node.contentDocument?.body || node.contentDocument?.documentElement
          if (frameRoot) stack.push(frameRoot)
        } catch {
          // Cross-origin frame cannot be traversed.
        }
      }
      const children = domChildren(node)
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(children[i])
      }

      const role = inferRole(node)
      if (wantedRole && !matchesSemanticRole(role, wantedRole)) continue
      const actionable = isActionSuitableForSemantic(node, role)
      if (!wantedRole && !actionable) {
        const isLeafLike = children.length === 0
        if (!isLeafLike || !wantedNameLower) continue
      }

      const candidateName = normalizeWhitespace(accessibleName(node, role))
      const tier = semanticNameScore(candidateName, wantedNameLower, exact, hasWantedName)
      if (tier < 0) continue

      const rect = domRect(node)
      const blocker = elementVisibilityBlocker(node, rect, null, ancestorCache)
      if (blocker) {
        hiddenMatches += 1
        firstVisibilityBlocker ??= blocker
        continue
      }
      const inViewport = isInViewportWithFrameClipping(node, rect)
      const candidate = {
        element: node,
        role,
        name: candidateName,
        tier,
        offscreen: inViewport ? 0 : 1,
        nonActionable: actionable ? 0 : 1,
        nameLength: candidateName.length,
      }
      if (best && sameSemanticRank(candidate, best)) {
        if (best.element.contains?.(candidate.element) && best.element !== candidate.element) {
          best = candidate
          if (bestTieCount === 1) tiedNames = [candidate.name]
          continue
        }
        bestTieCount += 1
        if (tiedNames.length < 3) tiedNames.push(candidate.name)
      } else if (isBetterSemanticCandidate(candidate, best)) {
        best = candidate
        bestTieCount = 1
        tiedNames = [candidate.name]
      }
    }

    const descriptor = [
      wantedRoleRaw ? `role="${wantedRoleRaw}"` : '',
      hasWantedName ? `name="${wantedName}"` : '',
      exact ? 'exact=true' : '',
    ]
      .filter(Boolean)
      .join(' ')

    if (!best) {
      if (hiddenMatches > 0) {
        return errorResult(
          'element_not_visible',
          `Matched ${hiddenMatches} hidden element(s) for ${descriptor}, but none were visible. First blocked match: ${firstVisibilityBlocker}.`,
          'inspect'
        )
      }
      return errorResult(
        'element_not_found',
        `No visible element matched ${descriptor}.`,
        'inspect'
      )
    }

    if (bestTieCount > 1) {
      const sampleNames = tiedNames.map(value => JSON.stringify(value)).join(', ')
      return errorResult(
        'ambiguous_target',
        `Matched ${bestTieCount} visible elements for ${descriptor} (${sampleNames}). Provide a unique target or run browser_inspect.`,
        'inspect'
      )
    }

    return {
      ok: true,
      element: best.element,
      summary: {
        role: best.role,
        name: best.name,
        semanticTarget: {
          role: wantedRoleRaw || undefined,
          name: hasWantedName ? wantedName : undefined,
          exact: exact || undefined,
        },
      },
    }
  }

  function accessibleName(element, role) {
    const labelledBy = domAttribute(element, 'aria-labelledby')
    if (labelledBy) {
      const root = element.getRootNode?.()
      const doc = domOwnerDocument(element)
      const labelText = labelledBy
        .split(/\s+/)
        .map(id => {
          const labelled = root?.getElementById?.(id) ?? doc?.getElementById?.(id)
          return labelled?.innerText || labelled?.textContent || ''
        })
        .join(' ')
      if (normalizeWhitespace(labelText)) return normalizeWhitespace(labelText)
    }
    for (const attr of ['aria-label', 'alt', 'title']) {
      const value = domAttribute(element, attr)
      if (normalizeWhitespace(value)) return normalizeWhitespace(value)
    }
    if (
      [
        'textbox',
        'searchbox',
        'spinbutton',
        'slider',
        'checkbox',
        'radio',
        'switch',
        'combobox',
      ].includes(role)
    ) {
      const id = element.id
      if (id) {
        const label = domOwnerDocument(element).querySelector(`label[for="${cssEscape(id)}"]`)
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
      const placeholder = domAttribute(element, 'placeholder')
      if (normalizeWhitespace(placeholder)) return normalizeWhitespace(placeholder)
    }
    return normalizeWhitespace(domInnerText(element) || domTextContent(element) || '')
  }

  function valueFor(element) {
    if (!element || !element.isConnected) return undefined
    if (domTagName(element) === 'select') {
      return Array.from(element.selectedOptions || [])
        .map(option => option.value)
        .join(',')
    }
    if (isValueElement(element)) {
      if (inputType(element) === 'password') return '[redacted]'
      return trimText(String(element.value || ''), 120)
    }
    if (element.isContentEditable)
      return trimText(domInnerText(element) || domTextContent(element) || '', 120)
    return undefined
  }

  function visibleDialogCount(doc) {
    const ancestorCache = createAncestorVisibilityCache()
    let count = 0
    let current = doc
    for (let depth = 0; current && depth < 20; depth++) {
      for (const element of current.querySelectorAll(
        'dialog[open], [role="dialog"], [role="alertdialog"]'
      )) {
        if (cachedSubtreeVisibilityBlocker(element, ancestorCache)) continue
        if (!elementVisibilityBlocker(element, rectFor(element), null, ancestorCache)) count++
      }
      const frame = safeFrameElement(current.defaultView)
      current = domOwnerDocument(frame) || null
    }
    return count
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

  function inputType(element) {
    return domTagName(element) === 'input'
      ? (domAttribute(element, 'type') || 'text').toLowerCase()
      : ''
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

  function cssEscape(value) {
    if (window.CSS?.escape) return window.CSS.escape(value)
    return String(value).replace(/["\\]/g, '\\$&')
  }

  function round(value) {
    return Math.round(Number(value || 0) * 100) / 100
  }

  function warning(code, message) {
    return { code, message }
  }

  function elapsed(start) {
    return Math.round(performance.now() - start)
  }

  function hashText(value) {
    const text = String(value || '')
    let hash = 0
    for (let index = 0; index < text.length; index += 1) {
      hash = (hash * 31 + text.charCodeAt(index)) | 0
    }
    return String(hash >>> 0)
  }
})()
