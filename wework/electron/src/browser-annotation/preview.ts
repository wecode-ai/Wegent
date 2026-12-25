import type { RuntimeComment, RuntimeDraft, RuntimeState } from './types.js'
import { annotationId, createAnchorResolver } from './anchors.js'

export const DESIGN_ATTRIBUTE = 'data-wework-browser-design'
export const DESIGN_STYLE_ATTRIBUTE = 'data-wework-browser-design-style'
type Design = Pick<RuntimeComment, 'textChange' | 'designChanges'>
type LiveDesign = {
  marker: string
  previous: string | null
  style?: HTMLStyleElement
  savedCss: string
  savedText?: Design['textChange']
  current?: Design['textChange']
  restore?: () => void
}

function replaceText(element: Element, change: NonNullable<Design['textChange']>) {
  if (element.childElementCount || element.textContent !== change.before) return
  const nodes = Array.from(element.childNodes).filter(
    (node): node is Text => node.nodeType === Node.TEXT_NODE
  )
  const original = nodes.map(node => node.data)
  const head = nodes[0] ?? document.createTextNode('')
  if (!nodes.length) element.append(head)
  head.data = change.after
  for (let i = 1; i < nodes.length; i++) nodes[i].data = ''
  return () => {
    // Never overwrite an independent change made by the site while previewing.
    if (head.data !== change.after || head.parentElement !== element) return
    if (!nodes.length) {
      head.remove()
      return
    }
    head.data = original[0]
    for (let i = 1; i < nodes.length; i++)
      if (nodes[i].parentElement === element && !nodes[i].data) nodes[i].data = original[i]
  }
}
function declarations(design: Design) {
  return design.designChanges
    .map(change => change.property + ': ' + change.value + ' !important;')
    .join(' ')
}

export class AnnotationPreview {
  private readonly styles = new Map<Element, LiveDesign>()
  private elements = new Map<string, Element>()
  private draftElement?: Element
  private original = false

  element(id: string) {
    return this.elements.get(id)
  }
  get draft() {
    return this.draftElement
  }

  private entry(element: Element) {
    let entry = this.styles.get(element)
    if (!entry) {
      entry = {
        marker: 'annotation-' + annotationId(),
        previous: element.getAttribute(DESIGN_ATTRIBUTE),
        savedCss: '',
      }
      this.styles.set(element, entry)
    }
    return entry
  }
  private apply(element: Element, entry: LiveDesign, draft?: Design) {
    const next = draft?.textChange ?? entry.savedText
    if (entry.current?.after !== next?.after || entry.current?.before !== next?.before) {
      entry.restore?.()
      entry.restore = next ? replaceText(element, next) : undefined
      entry.current = next
    }
    const css = entry.savedCss + (draft ? declarations(draft) : '')
    if (!css) {
      if (entry.style) this.removeStyle(entry, element)
      return
    }
    if (!entry.style?.isConnected) {
      entry.style = document.createElement('style')
      entry.style.setAttribute(DESIGN_STYLE_ATTRIBUTE, entry.marker)
      const tree = element.getRootNode()
      const container = tree instanceof ShadowRoot ? tree : document.head
      container?.append(entry.style)
    }
    if (element.getAttribute(DESIGN_ATTRIBUTE) !== entry.marker)
      element.setAttribute(DESIGN_ATTRIBUTE, entry.marker)
    const rule = '[' + DESIGN_ATTRIBUTE + '="' + entry.marker + '"]{' + css + '}'
    if (entry.style.textContent !== rule) entry.style.textContent = rule
  }
  private removeStyle(entry: LiveDesign, element: Element) {
    entry.style?.remove()
    entry.style = undefined
    if (element.getAttribute(DESIGN_ATTRIBUTE) !== entry.marker) return
    if (entry.previous === null) element.removeAttribute(DESIGN_ATTRIBUTE)
    else element.setAttribute(DESIGN_ATTRIBUTE, entry.previous)
  }
  update(draft: Design) {
    const target = this.draftElement
    if (this.original || !target?.isConnected) return
    this.apply(target, this.entry(target), draft)
  }

  /** Reconcile committed changes only on a state change or a detached target. */
  sync(state: RuntimeState, preview: (draft: RuntimeDraft) => Design) {
    const resolveAnchor = createAnchorResolver()
    this.original = state.originalView
    const elements = new Map<string, Element>()
    const committed = new Set<Element>()
    for (const { id, anchor, ...changes } of state.comments) {
      if (anchor.kind !== 'element') continue
      const cached = this.elements.get(id)
      const element = cached?.isConnected ? cached : resolveAnchor(anchor)
      if (!element) continue
      elements.set(id, element)
      if (
        this.original ||
        id === state.draft?.commentId ||
        (!changes.textChange && !changes.designChanges.length)
      )
        continue
      const entry = this.entry(element)
      if (!committed.has(element)) {
        entry.savedCss = ''
        entry.savedText = null
      }
      committed.add(element)
      entry.savedCss += declarations(changes)
      if (changes.textChange) entry.savedText = changes.textChange
    }
    this.elements = elements
    const { draft } = state
    this.draftElement =
      draft?.anchor.kind === 'element'
        ? ((draft.commentId ? elements.get(draft.commentId) : undefined) ??
          resolveAnchor(draft.anchor) ??
          undefined)
        : undefined
    if (!this.original && this.draftElement) this.entry(this.draftElement)
    for (const [element, entry] of this.styles) {
      if (!committed.has(element)) {
        entry.savedCss = ''
        entry.savedText = null
      }
      const editing = draft && this.draftElement === element && !this.original
      if (editing || committed.has(element))
        this.apply(element, entry, editing ? preview(draft) : undefined)
      else {
        entry.restore?.()
        this.removeStyle(entry, element)
        this.styles.delete(element)
      }
    }
  }

  hasDetachedTargets() {
    if (this.draftElement && !this.draftElement.isConnected) return true
    for (const element of this.elements.values()) if (!element.isConnected) return true
    return false
  }
}
