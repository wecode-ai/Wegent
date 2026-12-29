import { copy } from './copy.js'
import { cssEscape } from './anchors.js'
import { DESIGN_PROPERTIES, type RuntimeDraft, type Anchor, type DesignChange } from './types.js'
export function styleElement(element: HTMLElement, styles: Partial<CSSStyleDeclaration>) {
  Object.assign(element.style, styles)
  return element
}

export function editorButton(label: string, testId: string) {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('aria-label', label)
  button.setAttribute('data-testid', testId)
  styleElement(button, {
    alignItems: 'center',
    background: 'transparent',
    border: '0',
    borderRadius: '8px',
    color: 'inherit',
    cursor: 'pointer',
    display: 'flex',
    font: '500 13px system-ui, sans-serif',
    height: '28px',
    justifyContent: 'center',
    padding: '0 8px',
  })
  return button
}

export function bindButtonActivation(button: HTMLButtonElement, action: () => void) {
  let activated = false
  const activate = (event: MouseEvent | PointerEvent) => {
    if (event.type !== 'click' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (activated || button.disabled) return
    activated = true
    action()
  }
  button.addEventListener('pointerdown', activate)
  button.addEventListener('mousedown', activate)
  button.addEventListener('click', activate)
}

export function createAnnotationEditor(
  emit: (type: string, payload?: Record<string, unknown>) => void,
  renderImmediately: () => void,
  closeDraftLocally: () => void,
  markSubmitted: (id: string) => void,
  previewChanged: () => void
) {
  let editorDraftIdentity: string | null = null
  let editorComment = ''
  let editorDesignOpen = false
  let editorDesignValues: Record<string, string> = {}
  let editorNeedsFocus = false
  let includeScreenshot = false
  let lockRatio = false
  function editorIdentity(draft: RuntimeDraft) {
    const detail = draft.anchor.kind === 'text' ? `:${draft.anchor.textId}` : ''
    return `${draft.commentId ?? 'new'}:${draft.anchor.selector}${detail}`
  }

  function syncEditorState(draft: RuntimeDraft | null) {
    if (!draft) {
      editorDraftIdentity = null
      editorComment = ''
      editorDesignOpen = false
      editorDesignValues = {}
      return
    }
    const identity = editorIdentity(draft)
    if (editorDraftIdentity === identity) return
    editorDraftIdentity = identity
    includeScreenshot = false
    lockRatio = false
    editorComment = draft.comment
    editorDesignOpen = draft.designChanges.length > 0 || !!draft.textChange
    editorDesignValues = Object.fromEntries(
      draft.designChanges.map(change => [change.property, change.value])
    )
    if (draft.textChange) editorDesignValues.text = draft.textChange.after
    editorNeedsFocus = true
  }

  function editorTargetLabel(anchor: Anchor) {
    if (anchor.kind === 'text') return anchor.selectedText
    return (
      anchor.immediateText?.trim() ||
      anchor.name?.trim() ||
      anchor.title?.trim() ||
      anchor.role?.trim() ||
      anchor.selector
    )
  }

  function editorDesignChanges(draft: RuntimeDraft): DesignChange[] {
    return Object.entries(editorDesignValues).flatMap(([property, rawValue]) => {
      const value = rawValue.trim()
      if (!value || property === 'text' || !validProperty(property, value)) return []
      const previous = draft.designChanges.find(change => change.property === property)
      return [
        {
          property,
          value,
          previousValue: previous?.previousValue ?? draft.designValues[property] ?? '',
        },
      ]
    })
  }

  function validProperty(name: string, value: string) {
    return (
      name === 'text' ||
      !value.trim() ||
      (!/[;{}]|url\s*\(/i.test(value) && CSS.supports(name, value))
    )
  }
  function textEdit(draft: RuntimeDraft) {
    const before = draft.textChange?.before ?? draft.designValues.text
    const after = editorDesignValues.text
    return before !== undefined && after !== undefined && after !== before
      ? { before, after }
      : null
  }
  function preview(draft: RuntimeDraft) {
    return { designChanges: editorDesignChanges(draft), textChange: textEdit(draft) }
  }
  function editorDesignInputValue(property: string, value: string) {
    if (!['color', 'background-color', 'border-color'].includes(property)) return value
    const match = value.match(
      /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i
    )
    if (!match || (match[4] !== undefined && Number(match[4]) !== 1)) return value
    return `#${match
      .slice(1, 4)
      .map(component =>
        Math.round(Math.min(255, Math.max(0, Number(component))))
          .toString(16)
          .padStart(2, '0')
      )
      .join('')}`
  }

  function editorPosition(anchor: Anchor, width: number, height: number) {
    const margin = 16
    const gap = 12
    const maxX = Math.max(margin, innerWidth - width - margin)
    const maxY = Math.max(margin, innerHeight - height - margin)
    const x = Math.min(Math.max(margin, anchor.rect.x), maxX)
    const below = anchor.rect.y + anchor.rect.height + gap
    const above = anchor.rect.y - height - gap
    const y = below <= maxY ? below : Math.max(margin, above)
    return { x, y }
  }

  function editorPanel(draft: RuntimeDraft) {
    const suggestion = draft.anchor.kind === 'element' ? draft.anchor.siteSuggestion : undefined
    const width = Math.min(editorDesignOpen ? 392 : 356, Math.max(220, innerWidth - 24))
    const height = Math.max(
      160,
      Math.min(editorDesignOpen ? 550 : suggestion ? 286 : 224, innerHeight - 24)
    )
    const position = editorPosition(draft.anchor, width, height)
    let submit: HTMLButtonElement | null = null
    let submitted = false
    const submitDraft = () => {
      if (submitted) return
      const nextDesignChanges = editorDesignChanges(draft)
      if (
        submit?.disabled ||
        (editorComment.trim().length === 0 && nextDesignChanges.length === 0 && !textEdit(draft))
      )
        return
      submitted = true
      markSubmitted(editorIdentity(draft))
      emit('save-draft', {
        comment: editorComment,
        designChanges: nextDesignChanges,
        textChange: textEdit(draft),
        includeScreenshot: includeScreenshot && draft.screenshotState === 'ready',
      })
      closeDraftLocally()
    }
    const updateSubmitAvailability = () => {
      if (!submit) return
      submit.disabled =
        (editorComment.trim().length === 0 &&
          editorDesignChanges(draft).length === 0 &&
          !textEdit(draft)) ||
        Object.entries(editorDesignValues).some(([key, value]) => !validProperty(key, value))
      submit.style.opacity = submit.disabled ? '.35' : '1'
    }
    const surface = document.createElement('form')
    surface.setAttribute('data-testid', 'browser-annotation-editor-surface')
    styleElement(surface, {
      background: 'Canvas',
      border: '1px solid color-mix(in srgb, CanvasText 18%, transparent)',
      borderRadius: '22px',
      boxShadow: '0 18px 48px rgba(0, 0, 0, .28)',
      boxSizing: 'border-box',
      color: 'CanvasText',
      display: 'flex',
      flexDirection: 'column',
      height: `${height}px`,
      left: `${position.x}px`,
      overflow: 'hidden',
      pointerEvents: 'auto',
      position: 'fixed',
      top: `${position.y}px`,
      width: `${width}px`,
      zIndex: '4',
    })
    const header = styleElement(document.createElement('div'), {
      alignItems: 'center',
      display: 'flex',
      gap: '8px',
      minHeight: '50px',
      padding: '8px 12px 4px',
    })
    const designButton = editorButton(copy('design'), 'browser-annotation-design-button')
    designButton.textContent = '☷'
    designButton.style.width = '28px'
    designButton.style.padding = '0'
    if (editorDesignOpen)
      designButton.style.background = 'color-mix(in srgb, CanvasText 10%, transparent)'
    bindButtonActivation(designButton, () => {
      editorDesignOpen = !editorDesignOpen
      renderImmediately()
    })
    if (draft.anchor.kind === 'element') header.append(designButton)

    const chip = styleElement(document.createElement('span'), {
      alignItems: 'center',
      background: 'color-mix(in srgb, CanvasText 7%, transparent)',
      border: '1px solid color-mix(in srgb, CanvasText 14%, transparent)',
      borderRadius: '9px',
      display: 'flex',
      flex: '1',
      font: '12px system-ui, sans-serif',
      gap: '6px',
      minWidth: '0',
      overflow: 'hidden',
      padding: '3px 4px 3px 6px',
    })
    chip.setAttribute('data-testid', 'browser-annotation-selection-chip')
    const tag = styleElement(document.createElement('span'), {
      border: '1px solid color-mix(in srgb, CanvasText 14%, transparent)',
      borderRadius: '6px',
      flexShrink: '0',
      font: '12px ui-monospace, SFMono-Regular, Menlo, monospace',
      padding: '1px 5px',
    })
    tag.textContent =
      draft.anchor.kind === 'text' ? copy('text') : draft.anchor.tagName.toLowerCase()
    const label = styleElement(document.createElement('span'), {
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    })
    label.textContent = editorTargetLabel(draft.anchor)
    const remove = editorButton(copy('remove'), 'browser-annotation-remove-selection-button')
    remove.textContent = '×'
    remove.style.flexShrink = '0'
    remove.style.fontSize = '20px'
    remove.style.padding = '0'
    remove.style.width = '24px'
    bindButtonActivation(remove, () => emit('close-draft'))
    chip.append(tag, label, remove)
    header.append(chip)
    surface.append(header)
    if (suggestion) {
      const hint = styleElement(document.createElement('p'), {
        margin: '0',
        padding: '4px 16px',
        font: '12px system-ui,sans-serif',
        overflow: 'auto',
        maxHeight: '60px',
        overflowWrap: 'anywhere',
      })
      hint.dataset.testid = 'browser-annotation-site-suggestion'
      hint.textContent =
        copy('suggestion') +
        ' · ' +
        suggestion.origin +
        ' · ' +
        suggestion.label +
        ' — ' +
        suggestion.suggestion
      surface.append(hint)
    }

    if (editorDesignOpen) surface.append(editorDesignEditor(draft, updateSubmitAvailability))

    const textarea = document.createElement('textarea')
    textarea.setAttribute('aria-label', copy('comment'))
    textarea.setAttribute('data-testid', 'browser-annotation-comment-input')
    textarea.placeholder = editorDesignOpen ? copy('adjust') : copy('comment') + '…'
    textarea.value = editorComment
    styleElement(textarea, {
      background: 'transparent',
      border: '0',
      boxSizing: 'border-box',
      color: 'inherit',
      flex: editorDesignOpen ? '0 0 64px' : '1',
      font: '14px system-ui, sans-serif',
      minHeight: '56px',
      outline: 'none',
      padding: '8px 16px',
      resize: 'none',
      width: '100%',
    })
    textarea.addEventListener('input', () => {
      editorComment = textarea.value
      updateSubmitAvailability()
    })
    textarea.addEventListener('keydown', event => {
      if (
        event.key === 'Enter' &&
        !event.altKey &&
        !event.shiftKey &&
        (event.metaKey || event.ctrlKey)
      ) {
        event.preventDefault()
        surface.requestSubmit()
      }
    })
    surface.append(textarea)

    const footer = styleElement(document.createElement('div'), {
      alignItems: 'center',
      borderTop: '1px solid color-mix(in srgb, CanvasText 12%, transparent)',
      display: 'flex',
      flexShrink: '0',
      height: '48px',
      justifyContent: draft.commentId ? 'space-between' : 'flex-end',
      padding: '0 12px',
    })
    footer.setAttribute('data-testid', 'browser-annotation-footer-actions')
    if (draft.commentId) {
      const deleteButton = editorButton(copy('delete'), 'browser-annotation-delete-button')
      deleteButton.textContent = '⌫'
      bindButtonActivation(deleteButton, () => emit('delete-draft'))
      footer.append(deleteButton)
    }
    const include = styleElement(document.createElement('label'), {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '3px',
      font: '12px system-ui,sans-serif',
      marginRight: 'auto',
    })
    include.title = copy('image_hint')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.dataset.testid = 'browser-annotation-include-screenshot'
    checkbox.disabled = draft.screenshotState !== 'ready'
    checkbox.checked = includeScreenshot && !checkbox.disabled
    checkbox.onchange = () => {
      includeScreenshot = checkbox.checked
    }
    include.append(checkbox, copy('image'))
    footer.append(include)
    const actions = styleElement(document.createElement('div'), {
      display: 'flex',
      gap: '6px',
    })
    if (draft.commentId || editorDesignOpen) {
      const cancel = editorButton(copy('cancel'), 'browser-annotation-cancel-button')
      cancel.textContent = copy('cancel')
      cancel.style.border = '1px solid color-mix(in srgb, CanvasText 16%, transparent)'
      bindButtonActivation(cancel, () => emit('close-draft'))
      actions.append(cancel)
    }
    submit = editorButton(
      draft.commentId ? copy('update') : copy('create'),
      'browser-annotation-submit-button'
    )
    submit.type = 'submit'
    submit.textContent = draft.commentId ? copy('save') : editorDesignOpen ? copy('add') : '↑'
    submit.style.background = 'CanvasText'
    submit.style.color = 'Canvas'
    submit.style.minWidth = draft.commentId || editorDesignOpen ? '56px' : '28px'
    updateSubmitAvailability()
    bindButtonActivation(submit, submitDraft)
    actions.append(submit)
    footer.append(actions)
    surface.append(footer)

    const screenshotState = document.createElement('span')
    screenshotState.setAttribute(
      'data-testid',
      draft.screenshotState === 'ready'
        ? 'browser-annotation-screenshot-ready'
        : 'browser-annotation-screenshot-state'
    )
    screenshotState.hidden = true
    screenshotState.textContent = draft.screenshotState
    surface.append(screenshotState)

    surface.addEventListener('submit', event => {
      event.preventDefault()
      submitDraft()
    })
    queueMicrotask(() => {
      if (!editorNeedsFocus || !textarea.isConnected) return
      editorNeedsFocus = false
      textarea.focus()
    })
    return surface
  }

  function editorDesignEditor(draft: RuntimeDraft, updateSubmitAvailability: () => void) {
    const editor = styleElement(document.createElement('div'), {
      borderTop: '1px solid color-mix(in srgb, CanvasText 12%, transparent)',
      flex: '1',
      minHeight: '0',
      overflowY: 'auto',
      padding: '8px 16px',
    })
    editor.setAttribute('data-testid', 'browser-annotation-design-editor')
    const ratio =
      Number.parseFloat(draft.designValues.width) / Number.parseFloat(draft.designValues.height)
    const fields = new Map<string, HTMLInputElement>()
    const properties =
      typeof draft.designValues.text === 'string' || draft.textChange
        ? ['text', ...DESIGN_PROPERTIES]
        : DESIGN_PROPERTIES
    for (const property of properties) {
      if (property === 'width' && Number.isFinite(ratio) && ratio > 0) {
        const lock = styleElement(document.createElement('label'), {
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          margin: '6px 0',
          font: '13px system-ui,sans-serif',
        })
        const check = document.createElement('input')
        check.type = 'checkbox'
        check.dataset.testid = 'browser-annotation-lock-ratio'
        check.checked = lockRatio
        check.onchange = () => {
          lockRatio = check.checked
        }
        lock.append(check, copy('ratio'))
        editor.append(lock)
      }
      const row = styleElement(document.createElement('label'), {
        alignItems: 'center',
        display: 'grid',
        font: '13px system-ui, sans-serif',
        gap: '8px',
        gridTemplateColumns: 'minmax(0, 1fr) 150px 28px',
        minHeight: '34px',
      })
      const name = document.createElement('span')
      name.textContent = copy('adjustment_' + property)
      name.title = property
      const input = document.createElement('input')
      input.setAttribute(
        'data-testid',
        property === 'color'
          ? 'browser-annotation-design-color'
          : `browser-annotation-design-${property}`
      )
      const saved = draft.designChanges.find(change => change.property === property)
      const original =
        (property === 'text' ? draft.textChange?.before : saved?.previousValue) ??
        draft.designValues[property] ??
        ''
      input.value = editorDesignValues[property] ?? editorDesignInputValue(property, original)
      fields.set(property, input)
      input.setAttribute('aria-label', name.textContent)
      input.setCustomValidity(validProperty(property, input.value) ? '' : copy('invalid'))
      styleElement(input, {
        background: 'Canvas',
        border: '1px solid color-mix(in srgb, CanvasText 16%, transparent)',
        borderRadius: '8px',
        boxSizing: 'border-box',
        color: 'inherit',
        font: '12px ui-monospace, SFMono-Regular, Menlo, monospace',
        height: '28px',
        minWidth: '0',
        outline: 'none',
        padding: '0 8px',
      })
      input.addEventListener('input', () => {
        editorDesignValues[property] = input.value
        input.setCustomValidity(validProperty(property, input.value) ? '' : copy('invalid'))
        if (
          lockRatio &&
          (property === 'width' || property === 'height') &&
          /^\d+(?:\.\d+)?px$/.test(input.value)
        ) {
          const other = property === 'width' ? 'height' : 'width'
          const next = Number.parseFloat(input.value) * (property === 'width' ? 1 / ratio : ratio)
          const field = fields.get(other)
          if (field && Number.isFinite(next)) {
            field.value = editorDesignValues[other] = String(Math.round(next * 100) / 100) + 'px'
            field.setCustomValidity('')
          }
        }
        previewChanged()
        updateSubmitAvailability()
      })
      const reset = editorButton(
        copy('reset') + ' ' + name.textContent,
        `browser-annotation-reset-${property}`
      )
      reset.textContent = '↶'
      reset.style.padding = '0'
      bindButtonActivation(reset, () => {
        delete editorDesignValues[property]
        renderImmediately()
      })
      row.append(name, input, reset)
      editor.append(row)
    }
    return editor
  }

  interface EditorFocusSnapshot {
    testId: string
    selectionStart: number | null
    selectionEnd: number | null
  }

  function editorFocusSnapshot(root: ShadowRoot): EditorFocusSnapshot | null {
    const activeElement = root.activeElement
    if (
      !(activeElement instanceof HTMLInputElement) &&
      !(activeElement instanceof HTMLTextAreaElement)
    ) {
      return null
    }
    const testId = activeElement.dataset.testid
    if (!testId) return null
    return {
      testId,
      selectionStart: activeElement.selectionStart,
      selectionEnd: activeElement.selectionEnd,
    }
  }

  function restoreEditorFocus(root: ShadowRoot, snapshot: EditorFocusSnapshot | null) {
    if (!snapshot) return
    queueMicrotask(() => {
      const selector = `[data-testid="${cssEscape(snapshot.testId)}"]`
      const input = root.querySelector(selector)
      if (!(input instanceof HTMLInputElement) && !(input instanceof HTMLTextAreaElement)) return
      input.focus()
      if (snapshot.selectionStart !== null && snapshot.selectionEnd !== null) {
        input.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd)
      }
    })
  }

  return {
    preview,
    editorIdentity,
    editorFocusSnapshot,
    restoreEditorFocus,
    editorPanel,
    syncEditorState,
  }
}
