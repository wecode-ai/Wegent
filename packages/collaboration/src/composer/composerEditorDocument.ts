import { Slice, type Node as ProseMirrorNode } from 'prosemirror-model'
import { EditorState, Selection, TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import type {
  ComposerProseMirrorEditorProps,
  ComposerEditorSnapshot,
} from './ComposerProseMirrorEditor'
import {
  createComposerDocument,
  serializeComposerDocument,
  OBJECT_REPLACEMENT_CHARACTER,
} from './composerProseMirrorModel'
import {
  positionFromSerializedOffset,
  reuseComposerSerialization,
  serializeMarkdownDocument,
  serializedOffsetFromPosition,
} from './composerMarkdownSerializer'
import { parseComposerMentions } from './composerMentions'
import { nextComposerLinkInstance } from './composerLinks'
export const EXTERNAL_VALUE_META = 'composer-external-value'
export const REPLACE_VALUE_META = 'composer-replace-value'
export function editorAttributes(props: ComposerProseMirrorEditorProps): Record<string, string> {
  return {
    'data-testid': props.testId,
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': props.ariaLabel || props.placeholder,
    'aria-placeholder': props.placeholder,
    spellcheck: 'true',
    rows: String(props.rows),
    placeholder: props.placeholder,
    class: `${props.className} composer-prosemirror-editor relative z-30 whitespace-pre-wrap break-words`,
  }
}

export function keepTrailingComposerCaretVisible(view: EditorView): void {
  window.requestAnimationFrame(() => {
    if (view.isDestroyed || !view.dom.isConnected) return
    const selectionAtEnd = view.state.selection.head === view.state.doc.content.size - 1
    const scroller = view.dom.closest<HTMLElement>('[data-composer-scroll-container]') ?? view.dom
    if (!selectionAtEnd || scroller.scrollHeight <= scroller.clientHeight) return

    // WebKit reports the rectangle before consecutive trailing BR nodes, so
    // ProseMirror cannot scroll the actual caret into view on its own.
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight
  })
}

export function insertStructuredComposerText(view: EditorView, text: string): boolean {
  if (parseComposerMentions(text).length === 0) return false
  const document = createComposerDocument(text)
  view.dispatch(
    view.state.tr
      .replaceSelection(new Slice(document.content, 1, 1))
      .setMeta('uiEvent', 'input')
      .scrollIntoView()
  )
  return true
}

export function defineComposerValueProperty(view: EditorView): () => void {
  const element = view.dom
  Object.defineProperty(element, 'value', {
    configurable: true,
    get: () => serializeComposerDocument(view.state.doc),
    set: nextValue => {
      const value = String(nextValue ?? '')
      replaceComposerValue(view, value, value.length)
    },
  })
  // DevTools can retain a detached node beyond the lifetime of the view.
  return () => {
    Reflect.deleteProperty(element, 'value')
  }
}

export function readComposerSnapshot(state: EditorState): ComposerEditorSnapshot {
  const value = serializeComposerDocument(state.doc)
  const anchor = serializedOffsetFromPosition(state.doc, state.selection.anchor)
  const head = serializedOffsetFromPosition(state.doc, state.selection.head)
  return {
    value,
    selectionOffset: head,
    selectionStart: Math.min(anchor, head),
    selectionEnd: Math.max(anchor, head),
  }
}

export function emptySnapshot(): ComposerEditorSnapshot {
  return { value: '', selectionOffset: 0, selectionStart: 0, selectionEnd: 0 }
}

export function containsObjectReplacementCharacter(doc: ProseMirrorNode): boolean {
  let containsCharacter = false
  doc.descendants(node => {
    if (node.isText && node.text?.includes(OBJECT_REPLACEMENT_CHARACTER)) {
      containsCharacter = true
      return false
    }
    return !containsCharacter
  })
  return containsCharacter
}

function selectionAtOffset(doc: ProseMirrorNode, offset: number) {
  // A caret at the editable end needs no reverse index of the whole draft.
  if (doc.lastChild?.isTextblock && offset === serializeComposerDocument(doc).length) {
    return Selection.atEnd(doc)
  }
  return TextSelection.create(doc, positionFromSerializedOffset(doc, offset))
}

export function composerReplacementRange(before: string, after: string) {
  let start = 0
  let beforeEnd = before.length
  let afterEnd = after.length
  if (after.startsWith(before)) return { start: beforeEnd, beforeEnd, afterEnd }
  const commonLength = Math.min(beforeEnd, afterEnd)
  while (start < commonLength && before[start] === after[start]) start++
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--
    afterEnd--
  }
  return { start, beforeEnd, afterEnd }
}

export function replaceComposerValue(
  view: EditorView,
  value: string,
  selectionOffset?: number,
  external = false,
  scrollSelectionIntoView = false,
  preserveDraftSource = false
): void {
  if (view.isDestroyed) return
  const current = serializeMarkdownDocument(view.state.doc)
  if (current.text === value) {
    if (selectionOffset === undefined) return
    const selection = selectionAtOffset(view.state.doc, selectionOffset)
    if (selection.eq(view.state.selection)) {
      if (scrollSelectionIntoView) view.dispatch(view.state.tr.scrollIntoView())
      return
    }
    let selectionTransaction = view.state.tr.setSelection(selection)
    if (external) selectionTransaction = selectionTransaction.setMeta(EXTERNAL_VALUE_META, true)
    if (scrollSelectionIntoView) selectionTransaction = selectionTransaction.scrollIntoView()
    view.dispatch(selectionTransaction)
    return
  }

  // Match unchanged links on both sides of the edit, including repeated URLs.
  const instances = current.links.instancesByOffset
  const range = instances && composerReplacementRange(current.text, value)
  const linkInstanceAt = (offset?: number) => {
    if (offset === undefined || !range || !instances) return nextComposerLinkInstance()
    if (offset >= range.afterEnd) offset += range.beforeEnd - range.afterEnd
    else if (offset >= range.start) return nextComposerLinkInstance()
    return instances.get(offset) ?? nextComposerLinkInstance()
  }
  // A new paragraph cannot complete a destination in the previous paragraph.
  const labels = current.parsedLinks?.labels
  // Either draft may supply one of the two line breaks at the join.
  const join = current.text.length
  const appended = labels?.length && value.startsWith(current.text) &&
    value.slice(Math.max(0, join - 2), join + 2).includes('\n\n')
  const nextDoc = createComposerDocument(value, preserveDraftSource, linkInstanceAt, appended ? labels : undefined)
  // Keep unchanged nodes by identity. The table plugin otherwise searches
  // the old siblings again for every inline node in an unchanged paragraph.
  const before = view.state.doc.content
  const start = before.findDiffStart(nextDoc.content)
  let transaction = view.state.tr.setMeta(REPLACE_VALUE_META, { value, range, preserveDraftSource })
  if (start !== null) {
    const end = before.findDiffEnd(nextDoc.content)!
    // Repeated text can make the common prefix and suffix overlap.
    const overlap = Math.max(0, start - Math.min(end.a, end.b))
    const from = view.state.doc.resolve(start)
    const oldEnd = view.state.doc.resolve(end.a + overlap)
    const newEnd = nextDoc.resolve(end.b + overlap)
    // A partial slice crossing cells or list items would be fitted as pasted
    // content. Replace complete children of the shared container instead.
    const depth = Math.min(from.sharedDepth(oldEnd.pos), nextDoc.resolve(start).sharedDepth(newEnd.pos))
    const left = from.depth > depth ? from.before(depth + 1) : start
    const right = oldEnd.depth > depth ? oldEnd.after(depth + 1) : oldEnd.pos
    const nextRight = newEnd.depth > depth ? newEnd.after(depth + 1) : newEnd.pos
    transaction.replace(left, right, nextDoc.slice(left, nextRight))
  }
  reuseComposerSerialization(nextDoc, transaction.doc)
  if (selectionOffset !== undefined) {
    transaction = transaction.setSelection(selectionAtOffset(transaction.doc, selectionOffset))
  }
  if (external) transaction = transaction.setMeta(EXTERNAL_VALUE_META, true)
  if (scrollSelectionIntoView) transaction = transaction.scrollIntoView()
  view.dispatch(transaction)
}
