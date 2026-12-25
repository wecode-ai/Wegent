import assert from 'node:assert/strict'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'
import { waitForValue } from '../modules/wait.mjs'

const ANNOTATION_SELECTION = 'Selectable browser annotation'
const ANNOTATION_TEXT = ANNOTATION_SELECTION + ' text'
const ANNOTATION_NEXT_TEXT = 'Next annotation page'
const TEXT_COMMENT = 'Check this selection'
const DESIGN_COLOR = 'rgb(12, 34, 56)'

function findNodeByTestId(node, testId) {
  if (!node) return null
  const attributes = node.attributes ?? []
  for (let index = 0; index < attributes.length; index += 2) {
    if (attributes[index] === 'data-testid' && attributes[index + 1] === testId) return node
  }
  for (const child of node.children ?? []) {
    const found = findNodeByTestId(child, testId)
    if (found) return found
  }
  for (const shadowRoot of node.shadowRoots ?? []) {
    const found = findNodeByTestId(shadowRoot, testId)
    if (found) return found
  }
  if (node.contentDocument) return findNodeByTestId(node.contentDocument, testId)
  return null
}

function collectNodesWithAttribute(node, name, result = []) {
  if (!node) return result
  const attributes = node.attributes ?? []
  for (let index = 0; index < attributes.length; index += 2) {
    if (attributes[index] === name) {
      result.push(node)
      break
    }
  }
  for (const child of node.children ?? []) collectNodesWithAttribute(child, name, result)
  for (const shadowRoot of node.shadowRoots ?? []) {
    collectNodesWithAttribute(shadowRoot, name, result)
  }
  if (node.contentDocument) collectNodesWithAttribute(node.contentDocument, name, result)
  return result
}

function markerId(node) {
  const attributes = node.attributes ?? []
  const index = attributes.indexOf('data-annotation-id')
  assert.ok(index >= 0 && attributes[index + 1], 'Annotation marker must expose its comment ID')
  return attributes[index + 1]
}

export async function verifyBrowserAnnotationWorkflow({
  control,
  bridgeCall,
  activeWorkbenchSelector,
  annotationFixtureUrl,
  resultDir,
  uiTimeoutMs,
}) {
  const panel = activeWorkbenchSelector + ' [data-testid="workspace-browser-panel"]'
  const annotateButton = panel + ' [data-testid="workspace-browser-annotate-button"]'
  const closeButton = panel + ' [data-testid="workspace-browser-annotation-close-button"]'
  const clearButton = panel + ' [data-testid="workspace-browser-annotation-clear-button"]'
  const count = panel + ' [data-testid="workspace-browser-annotation-count"]'
  const originalViewButton =
    panel + ' [data-testid="workspace-browser-annotation-original-view-button"]'
  const confirmClear = '[data-testid="workspace-browser-annotation-discard-confirm-button"]'

  const opened = await bridgeCall({
    action: 'open',
    url: annotationFixtureUrl,
    timeoutMs: 8_000,
  })
  assert.equal(opened.ok, true, 'Annotation fixture did not open: ' + JSON.stringify(opened))
  const loaded = await bridgeCall({
    action: 'waitFor',
    options: { condition: { selectorVisible: '#annotation-text' } },
    timeoutMs: 5_000,
  })
  assert.equal(loaded.ok, true, 'Annotation fixture did not load: ' + JSON.stringify(loaded))

  const devtools = await createDevtoolsClient(resultDir, uiTimeoutMs)
  let targetId
  let holdingOriginalView = false
  try {
    const target = await waitForValue(
      async () =>
        (await devtools({ action: 'targets' })).find(item =>
          item.url.startsWith(annotationFixtureUrl)
        ),
      value => value,
      'The annotation fixture browser target is unavailable',
      uiTimeoutMs
    )
    targetId = target.id
    const cdp = (method, params = {}) =>
      devtools({ action: 'command', target: targetId, method, params })

    const evalPage = async expression => {
      const response = await cdp('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      assert.ok(
        !response.exceptionDetails,
        response.exceptionDetails?.exception?.description ?? response.exceptionDetails?.text
      )
      return response.result?.value
    }

    const findShadowNode = async testId => {
      const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true })
      return findNodeByTestId(root, testId)
    }

    const waitForShadowNode = (testId, present = true) =>
      waitForValue(
        () => findShadowNode(testId),
        node => (present ? node : !node),
        'Browser annotation node ' + testId + (present ? ' did not appear' : ' did not disappear'),
        uiTimeoutMs
      )

    const waitForShadowObject = testId =>
      waitForValue(
        async () => {
          const node = await findShadowNode(testId)
          if (!node) return null
          try {
            const { object } = await cdp('DOM.resolveNode', { nodeId: node.nodeId })
            return object?.objectId ? object : null
          } catch {
            return null
          }
        },
        object => Boolean(object?.objectId),
        'Browser annotation node ' + testId + ' could not be resolved',
        uiTimeoutMs
      )

    const callOnObject = async (objectId, functionDeclaration, args = []) => {
      const response = await cdp('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration,
        arguments: args.map(value => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      })
      assert.ok(
        !response.exceptionDetails,
        response.exceptionDetails?.exception?.description ?? response.exceptionDetails?.text
      )
      return response.result?.value
    }

    const withShadowNode = async (testId, operation) => {
      const object = await waitForShadowObject(testId)
      try {
        return await operation(object.objectId)
      } finally {
        await cdp('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {})
      }
    }

    const clickRect = async rect => {
      const x = Math.round(rect.x + rect.width / 2)
      const y = Math.round(rect.y + rect.height / 2)
      await cdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      })
      await cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      await cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    }

    const clickShadowNode = async (testId, scroll = false) => {
      const rect = await withShadowNode(testId, objectId =>
        callOnObject(
          objectId,
          [
            'function (scroll) {',
            '  if (scroll) this.scrollIntoView({ block: "center", inline: "center" })',
            '  const rect = this.getBoundingClientRect()',
            '  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }',
            '}',
          ].join('\n'),
          [scroll]
        )
      )
      assert.ok(
        rect && rect.width > 0 && rect.height > 0,
        'Browser annotation node ' + testId + ' has no clickable bounds'
      )
      await clickRect(rect)
    }

    const pageRect = selector =>
      waitForValue(
        () =>
          evalPage(
            [
              '(() => {',
              '  const element = document.querySelector(' + JSON.stringify(selector) + ')',
              '  if (!element) return null',
              '  const rect = element.getBoundingClientRect()',
              '  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }',
              '})()',
            ].join('\n')
          ),
        rect => (rect && rect.width > 0 && rect.height > 0 ? rect : false),
        'Page target ' + selector + ' is unavailable',
        uiTimeoutMs
      )

    const clickPageTarget = async selector => {
      await clickRect(await pageRect(selector))
    }

    const fillShadowInput = async (testId, text, select = false) => {
      await clickShadowNode(testId, true)
      await waitForValue(
        () =>
          withShadowNode(testId, objectId =>
            callOnObject(
              objectId,
              'function () { return this.getRootNode().activeElement === this }'
            )
          ),
        focused => focused === true,
        'Browser annotation input ' + testId + ' did not receive focus',
        uiTimeoutMs
      )
      if (select) {
        await withShadowNode(testId, objectId =>
          callOnObject(objectId, 'function () { this.select() }')
        )
      }
      await cdp('Input.insertText', { text })
    }

    const readShadowValue = testId =>
      withShadowNode(testId, objectId =>
        callOnObject(objectId, 'function () { return this.value }')
      )

    const readButtonStyle = (selector = '#annotation-button') =>
      evalPage(
        [
          '(() => {',
          '  const element = document.querySelector(' + JSON.stringify(selector) + ')',
          '  if (!element) return null',
          '  return {',
          '    design: element.getAttribute("data-wework-browser-design"),',
          '    color: getComputedStyle(element).color,',
          '  }',
          '})()',
        ].join('\n')
      )

    const waitForMarkerCount = expected =>
      waitForValue(
        async () => {
          const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true })
          return collectNodesWithAttribute(root, 'data-wework-browser-annotation-marker')
        },
        markers => markers.length === expected,
        'Expected ' + expected + ' browser annotation markers',
        uiTimeoutMs
      )

    const readMarkerPositions = async () => {
      const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true })
      return collectNodesWithAttribute(root, 'data-wework-browser-annotation-marker')
        .map(node => {
          const attributes = node.attributes ?? []
          const styleIndex = attributes.indexOf('style')
          const style = styleIndex >= 0 ? attributes[styleIndex + 1] : ''
          const left = Number(/left:\s*(-?[\d.]+)px/.exec(style)?.[1])
          const top = Number(/top:\s*(-?[\d.]+)px/.exec(style)?.[1])
          return Number.isFinite(left) && Number.isFinite(top)
            ? { id: markerId(node), left, top }
            : null
        })
        .filter(Boolean)
    }

    const waitForEditorSettled = async () => {
      await waitForShadowNode('browser-annotation-editor-surface')
      await waitForValue(
        async () => {
          // A successful capture replaces the status span. Read both states from one snapshot.
          const editor = await findShadowNode('browser-annotation-editor-surface')
          if (findNodeByTestId(editor, 'browser-annotation-screenshot-ready')) return 'ready'
          const state = findNodeByTestId(editor, 'browser-annotation-screenshot-state')
          return state?.children?.[0]?.nodeValue ?? null
        },
        state => state === 'ready' || state === 'failed',
        'The browser annotation draft screenshot did not settle',
        uiTimeoutMs
      )
    }

    const waitForButtonStyle = (expected, message, selector = '#annotation-button') =>
      waitForValue(
        () => readButtonStyle(selector),
        style => {
          if (!style) return false
          if (expected === 'applied') return Boolean(style.design) && style.color === DESIGN_COLOR
          return !style.design && style.color === expected
        },
        message,
        uiTimeoutMs
      )

    await cdp('DOM.enable')
    await evalPage('window.getSelection()?.removeAllRanges(); true')
    await control.command('clickWhenEnabled', annotateButton, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', closeButton, { visible: true, timeoutMs: uiTimeoutMs })
    await waitForShadowNode('browser-annotation-toolbar')

    const drag = await waitForValue(
      () =>
        evalPage(
          [
            '(() => {',
            '  const element = document.getElementById("annotation-text")',
            '  if (!element) return null',
            '  const node = [...element.childNodes].find(',
            '    child => child.nodeType === Node.TEXT_NODE && child.data.includes("Selectable")',
            '  )',
            '  if (!node) return null',
            '  const range = document.createRange()',
            '  const start = node.data.indexOf("Selectable")',
            '  range.setStart(node, start)',
            '  range.setEnd(node, start + ' + ANNOTATION_SELECTION.length + ')',
            '  const rects = [...range.getClientRects()].filter(',
            '    rect => rect.width > 0 && rect.height > 0',
            '  )',
            '  const first = rects[0]',
            '  const last = rects[rects.length - 1]',
            '  if (!first || !last) return null',
            '  return {',
            '    startX: first.left + 1,',
            '    startY: first.top + first.height / 2,',
            '    endX: last.right - 1,',
            '    endY: last.top + last.height / 2,',
            '  }',
            '})()',
          ].join('\n')
        ),
      value => value,
      'The annotation text range is unavailable',
      uiTimeoutMs
    )

    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: drag.startX,
      y: drag.startY,
      button: 'none',
    })
    await cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: drag.startX,
      y: drag.startY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    let selectedText
    try {
      await cdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: drag.endX,
        y: drag.endY,
        button: 'left',
        buttons: 1,
      })
      // Releasing opens the editor, whose textarea takes over the document selection.
      selectedText = await waitForValue(
        () => evalPage('window.getSelection()?.toString() ?? ""'),
        value => value === ANNOTATION_SELECTION,
        'Dragging must select the requested browser page text',
        uiTimeoutMs
      )
    } finally {
      await cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: drag.endX,
        y: drag.endY,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    }

    await waitForEditorSettled()
    const chipLabels = await withShadowNode('browser-annotation-selection-chip', objectId =>
      callOnObject(
        objectId,
        'function () { return Array.from(this.children, child => child.textContent) }'
      )
    )
    assert.ok(
      chipLabels.includes(selectedText),
      'The text annotation chip did not expose the selection: ' +
        JSON.stringify({ chipLabels, selectedText })
    )

    await fillShadowInput('browser-annotation-comment-input', TEXT_COMMENT)
    await waitForValue(
      () => readShadowValue('browser-annotation-comment-input'),
      value => value === TEXT_COMMENT,
      'The annotation comment editor did not accept text input',
      uiTimeoutMs
    )
    await waitForValue(
      () =>
        withShadowNode('browser-annotation-submit-button', objectId =>
          callOnObject(objectId, 'function () { return this.disabled }')
        ),
      disabled => disabled === false,
      'The text annotation submit button remained disabled',
      uiTimeoutMs
    )
    await clickShadowNode('browser-annotation-submit-button')
    await waitForShadowNode('browser-annotation-editor-surface', false)
    await control.command('waitFor', count, { text: '1', timeoutMs: uiTimeoutMs })
    const [textMarker] = await waitForMarkerCount(1)
    const textMarkerId = markerId(textMarker)

    // Put an identical line before the saved range. Reopening must preserve the
    // original text node, even when both the page and its paragraph scroll.
    await evalPage(`(() => {
      const paragraph = document.getElementById('annotation-text')
      const duplicate = document.createElement('span')
      duplicate.textContent = ${JSON.stringify(ANNOTATION_SELECTION)}
      duplicate.style.display = 'block'
      paragraph.prepend(duplicate)
      const spacer = document.createElement('span')
      spacer.style.cssText = 'display:block;height:200px'
      paragraph.append(spacer)
      paragraph.style.cssText = 'max-height:6em;overflow:auto;transform-origin:0 0'
      document.body.style.minHeight = '200vh'
    })()`)
    for (const [pageY, paragraphY, scale] of [
      [24, 10, 1],
      [0, 0, 0.5],
    ]) {
      await control.command('clickWhenEnabled', closeButton, { timeoutMs: uiTimeoutMs })
      await waitForShadowNode('browser-annotation-toolbar', false)
      await waitForMarkerCount(0)
      // Collapse the live range and change the paragraph without changing the selected text.
      await evalPage(`(() => {
        const paragraph = document.getElementById('annotation-text')
        paragraph.remove()
        document.body.prepend(paragraph)
        const empty = document.createElement('span')
        empty.className = 'annotation-empty'
        paragraph.append(empty)
        paragraph.style.transform = 'scale(${scale})'
      })()`)
      await control.command('clickWhenEnabled', annotateButton, { timeoutMs: uiTimeoutMs })
      await waitForShadowNode('browser-annotation-toolbar')
      await waitForMarkerCount(1)
      await evalPage(`window.scrollTo(0, ${pageY})
        document.getElementById('annotation-text').scrollTop = ${paragraphY}`)
      await waitForValue(
        () =>
          withShadowNode('browser-annotation-marker-' + textMarkerId, objectId =>
            callOnObject(
              objectId,
              `function (pageY, paragraphY, scale) {
                const paragraph = document.getElementById('annotation-text')
                const original = document.createRange()
                original.selectNodeContents(paragraph.childNodes[1])
                const target = original.getClientRects()[0]
                const marker = this.getBoundingClientRect()
                return window.scrollY === pageY && paragraph.scrollTop === paragraphY &&
                  new DOMMatrix(getComputedStyle(paragraph).transform).d === scale &&
                  Math.abs(marker.top + marker.height / 2 - target.top) < 1
              }`,
              [pageY, paragraphY, scale]
            )
          ),
        aligned => aligned,
        'Reopened marker lost the original occurrence after page and paragraph scrolling',
        uiTimeoutMs
      )
    }
    await evalPage(`(() => {
      const paragraph = document.getElementById('annotation-text')
      paragraph.querySelectorAll('.annotation-empty').forEach(span => span.remove())
      paragraph.firstElementChild.remove()
      paragraph.lastElementChild.remove()
      paragraph.style.cssText = ''
      document.body.style.minHeight = ''
    })()`)

    // The static inner scroller must not move the absolute text. Reassign its
    // containing block between two slots with identical initial geometry.
    await evalPage(`(() => {
      const text = document.getElementById('annotation-text')
      const host = document.createElement('div')
      host.style.cssText = 'position:relative;height:112px'
      const shadow = host.attachShadow({ mode: 'open' })
      for (const name of ['first', 'second']) {
        const pane = document.createElement('div')
        pane.style.cssText = 'position:absolute;inset:0;overflow:auto'
        const slot = document.createElement('slot')
        slot.name = name
        pane.append(slot)
        shadow.append(pane)
      }
      const outer = document.createElement('div')
      outer.slot = 'first'
      outer.style.cssText = 'position:relative;overflow:auto;height:144px'
      const inner = document.createElement('div')
      inner.style.cssText = 'overflow:auto;height:240px'
      const spacer = document.createElement('div')
      spacer.style.height = '400px'
      text.before(host)
      host.append(outer)
      outer.append(inner)
      inner.append(text, spacer)
      text.style.cssText = 'position:absolute;top:72px;left:0'
    })()`)
    for (const [slot, paneY, outerY, innerY, direct = false, swapNames = false] of [
      ['first', 0, 0, 0],
      ['first', 8, 12, 36],
      ['first', 0, 0, 0],
      ['second', 16, 24, 20],
      ['second', 0, 0, 0],
      ['first', 12, 0, 0],
      ['first', 0, 0, 0, true],
      ['first', 20, 0, 0, true, true],
      ['second', 8, 0, 0, true],
      ['first', 0, 0, 0, true],
    ]) {
      await evalPage(`(() => {
        const text = document.getElementById('annotation-text')
        const outer = text.assignedSlot ? text.previousElementSibling : text.parentElement.parentElement
        const inner = outer.firstElementChild
        if (outer.slot !== '${slot}') outer.slot = '${slot}'
        if (${direct}) {
          if (text.slot !== '${slot}') text.slot = '${slot}'
          if (text.parentElement !== outer.parentElement) outer.after(text)
        }
        if (${swapNames}) {
          const [first, second] = text.parentElement.shadowRoot.querySelectorAll('slot')
          first.name = 'second'
          second.name = 'first'
          if (text.assignedSlot !== second) throw new Error('The shadow slot did not change')
        }
        outer.assignedSlot.parentElement.scrollTop = ${paneY}
        outer.scrollTop = ${outerY}
        inner.scrollTop = ${innerY}
      })()`)
      await waitForValue(
        () =>
          withShadowNode('browser-annotation-marker-' + textMarkerId, objectId =>
            callOnObject(
              objectId,
              `function (slot, paneY, outerY, innerY, direct) {
                const text = document.getElementById('annotation-text')
                const outer = direct ? text.previousElementSibling : text.parentElement.parentElement
                const inner = outer.firstElementChild
                const range = document.createRange()
                range.selectNodeContents(text)
                const marker = this.getBoundingClientRect()
                return getComputedStyle(text).position === 'absolute' &&
                  (direct ? text.assignedSlot === outer.assignedSlot : text.offsetParent === outer) &&
                  outer.assignedSlot.name === slot && outer.assignedSlot.parentElement.scrollTop === paneY &&
                  outer.scrollTop === outerY && inner.scrollTop === innerY &&
                  Math.abs(marker.top + marker.height / 2 - range.getClientRects()[0].top) < 1
              }`,
              [slot, paneY, outerY, innerY, direct]
            )
          ),
        aligned => aligned,
        'Absolute text marker drifted in slot ' + slot + ' at offsets ' + [paneY, outerY, innerY],
        uiTimeoutMs
      )
    }
    await evalPage(`(() => {
      const text = document.getElementById('annotation-text')
      text.parentElement.replaceWith(text)
      text.removeAttribute('slot')
      text.style.cssText = ''
    })()`)

    const originalColor = await waitForValue(
      readButtonStyle,
      style => style?.color,
      'The annotation target style is unavailable',
      uiTimeoutMs
    )
    await clickPageTarget('#annotation-button')
    await waitForEditorSettled()
    await waitForShadowNode('browser-annotation-design-button')
    await clickShadowNode('browser-annotation-design-button')
    await waitForShadowNode('browser-annotation-design-editor')
    await fillShadowInput('browser-annotation-design-color', DESIGN_COLOR, true)
    await waitForValue(
      () => readShadowValue('browser-annotation-design-color'),
      value => value === DESIGN_COLOR,
      'The annotation design input did not accept the color value',
      uiTimeoutMs
    )
    await waitForValue(
      () =>
        withShadowNode('browser-annotation-submit-button', objectId =>
          callOnObject(objectId, 'function () { return this.disabled }')
        ),
      disabled => disabled === false,
      'The design annotation submit button remained disabled',
      uiTimeoutMs
    )
    await clickShadowNode('browser-annotation-submit-button')
    await waitForShadowNode('browser-annotation-editor-surface', false)
    await control.command('waitFor', count, { text: '2', timeoutMs: uiTimeoutMs })
    await waitForMarkerCount(2)
    await waitForButtonStyle('applied', 'The saved annotation design was not applied to the page')

    await control.command('waitFor', originalViewButton + ':not(:disabled)', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('pointerDownOnly', originalViewButton)
    holdingOriginalView = true
    await waitForButtonStyle(
      originalColor,
      'Holding Original View did not restore the original page style'
    )
    await control.command('waitFor', panel + '[data-browser-annotation-original-view="true"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('pointerUp', 'body')
    holdingOriginalView = false
    await waitForButtonStyle('applied', 'Releasing Original View did not reapply the design')
    await control.command('waitFor', panel + '[data-browser-annotation-original-view="false"]', {
      timeoutMs: uiTimeoutMs,
    })

    const markersBeforeMove = await readMarkerPositions()
    assert.equal(markersBeforeMove.length, 2, 'Expected two annotation markers before moving text')
    const before = markersBeforeMove.find(marker => marker.id === textMarkerId)
    assert.ok(before, 'The saved text marker must still be present')
    await evalPage(
      [
        '(() => {',
        '  const text = document.getElementById("annotation-text")',
        '  document.body.append(text)',
        '  return true',
        '})()',
      ].join('\n')
    )
    await waitForValue(
      readMarkerPositions,
      positions =>
        positions.length === 2 &&
        positions.some(
          position =>
            position.id === textMarkerId &&
            (before.left !== position.left || before.top !== position.top)
        ),
      'Moving the annotated text did not update its marker',
      uiTimeoutMs
    )

    await evalPage(
      [
        '(() => {',
        '  const text = document.getElementById("annotation-text")',
        '  const node = [...text.childNodes].find(child => child.nodeType === Node.TEXT_NODE)',
        '  node.replaceWith(document.createTextNode("Replaced annotation text"))',
        '  return true',
        '})()',
      ].join('\n')
    )
    await control.command('waitFor', panel + ' [data-testid="browser-annotation-unresolved"]', {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await evalPage(
      [
        '(() => {',
        '  const text = document.getElementById("annotation-text")',
        '  const node = [...text.childNodes].find(child => child.nodeType === Node.TEXT_NODE)',
        '  node.replaceWith(document.createTextNode(' + JSON.stringify(ANNOTATION_TEXT) + '))',
        '  return true',
        '})()',
      ].join('\n')
    )
    await control.command('waitFor', panel + ' [data-testid="browser-annotation-unresolved"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    await waitForMarkerCount(2)

    await evalPage(
      [
        '(() => {',
        '  const original = document.getElementById("annotation-button")',
        '  const replacement = document.createElement("button")',
        '  replacement.id = "annotation-button-replaced"',
        '  replacement.type = "button"',
        '  replacement.textContent = "Annotation design target"',
        '  original.replaceWith(replacement)',
        '  sessionStorage.setItem("annotation-target-replaced", "1")',
        '  return true',
        '})()',
      ].join('\n')
    )
    await waitForMarkerCount(2)
    await waitForButtonStyle(
      'applied',
      'The saved annotation design did not survive replacing the target node',
      '#annotation-button-replaced'
    )
    await control.command('waitFor', panel + ' [data-testid="browser-annotation-unresolved"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })

    const reloaded = await bridgeCall({ action: 'reload', timeoutMs: 8_000 })
    assert.equal(
      reloaded.ok,
      true,
      'Annotation same-URL reload failed: ' + JSON.stringify(reloaded)
    )
    const reloadedTarget = await bridgeCall({
      action: 'waitFor',
      options: { condition: { selectorVisible: '#annotation-button-replaced' } },
      timeoutMs: 5_000,
    })
    assert.equal(
      reloadedTarget.ok,
      true,
      'The replaced annotation target did not reload: ' + JSON.stringify(reloadedTarget)
    )
    await waitForMarkerCount(2)
    await waitForButtonStyle(
      'applied',
      'The saved annotation design did not survive a same-URL reload',
      '#annotation-button-replaced'
    )
    await control.command('waitFor', panel + ' [data-testid="browser-annotation-unresolved"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })

    const nextUrl = annotationFixtureUrl + '?next=1'
    const navigated = await bridgeCall({ action: 'navigate', url: nextUrl, timeoutMs: 8_000 })
    assert.equal(navigated.ok, true, 'Annotation navigation failed: ' + JSON.stringify(navigated))
    const nextLoaded = await bridgeCall({
      action: 'waitFor',
      options: { condition: { textVisible: ANNOTATION_NEXT_TEXT } },
      timeoutMs: 5_000,
    })
    assert.equal(
      nextLoaded.ok,
      true,
      'Next annotation page did not load: ' + JSON.stringify(nextLoaded)
    )
    await control.command('waitFor', annotateButton, { visible: true, timeoutMs: uiTimeoutMs })
    const returned = await bridgeCall({ action: 'back', timeoutMs: 8_000 })
    assert.equal(
      returned.ok,
      true,
      'Annotation back navigation failed: ' + JSON.stringify(returned)
    )
    const originalLoaded = await bridgeCall({
      action: 'waitFor',
      options: { condition: { textVisible: ANNOTATION_TEXT } },
      timeoutMs: 5_000,
    })
    assert.equal(
      originalLoaded.ok,
      true,
      'Original annotation page did not return: ' + JSON.stringify(originalLoaded)
    )
    await waitForButtonStyle(
      'applied',
      'The annotation design did not survive navigation back',
      '#annotation-button-replaced'
    )

    await control.command('clickWhenEnabled', annotateButton, { timeoutMs: uiTimeoutMs })
    await waitForShadowNode('browser-annotation-toolbar')
    await control.command('waitFor', count, { text: '2', timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', clearButton, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', confirmClear, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('click', confirmClear)
    await control.command('waitFor', count, { visible: false, timeoutMs: uiTimeoutMs })
    await waitForMarkerCount(0)
    await waitForButtonStyle(
      originalColor,
      'Clearing annotations did not restore the page style',
      '#annotation-button-replaced'
    )
    await evalPage('sessionStorage.removeItem("annotation-target-replaced"); true')
    await control.command('clickWhenEnabled', closeButton, { timeoutMs: uiTimeoutMs })
    await waitForShadowNode('browser-annotation-toolbar', false)
    await control.command('waitFor', annotateButton, { visible: true, timeoutMs: uiTimeoutMs })
  } finally {
    if (holdingOriginalView) await control.command('pointerUp', 'body').catch(() => {})
    if (targetId) await devtools({ action: 'detach', target: targetId }).catch(() => {})
  }
}
