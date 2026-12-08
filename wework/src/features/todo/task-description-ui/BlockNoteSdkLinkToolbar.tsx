import { useBlockNoteSdkPopupRef } from './blockNoteSdkPopupPresence'
import { LinkToolbarExtension } from '@blocknote/core/extensions'
import { LinkToolbar, useBlockNoteEditor, useExtension } from '@blocknote/react'
import { hoverCard } from '@ui-sdk/core/hover-card'
import { usePart, usePrimitive } from '@ui-sdk/react/primitive'
import { HoverCardContent } from '@wegent/collaboration/controls/HoverCard'
import { useCallback, useRef, useState } from 'react'

type Link = {
  url: string
  text: string
  range: { from: number; to: number }
  element: HTMLAnchorElement
}

type HoverCardInstance = ReturnType<typeof usePrimitive<typeof hoverCard>>['instance']
type LinkExtension = ReturnType<typeof useExtension<typeof LinkToolbarExtension>>

const EMPTY_SLOT_PROPS = {}

function createLinkAnchorBox() {
  let element: HTMLAnchorElement | undefined
  let rect: DOMRect | undefined
  let lastRect: DOMRect | undefined
  const read = () => {
    if (element?.isConnected && element.getClientRects().length > 0) {
      lastRect = element.getBoundingClientRect()
      return lastRect
    }
    return lastRect ?? new DOMRect()
  }
  // Expose a plain coordinate anchor (no nodeType or getBoundingClientRect) so
  // @ui-sdk neither writes CSS anchor-name onto ProseMirror <a> nodes nor keeps
  // a per-frame rAF loop running once layout settles, while still re-reading on
  // scroll/resize/mutation wakes and explicit link switches.
  const anchor = {
    get x() {
      rect = read()
      return rect.x
    },
    get y() {
      return (rect ?? read()).y
    },
    get width() {
      return (rect ?? read()).width
    },
    get height() {
      const value = (rect ?? read()).height
      rect = undefined
      return value
    },
  }
  return {
    anchor,
    setElement(next: HTMLAnchorElement | undefined) {
      element = next
      rect = undefined
    },
  }
}

function sameLink(current: Link | undefined, next: Link | undefined): boolean {
  if (current === next) return true
  if (!current || !next) return false
  return (
    current.url === next.url &&
    current.text === next.text &&
    current.range.from === next.range.from &&
    current.range.to === next.range.to &&
    current.element === next.element
  )
}

function resolveEditorAnchor(
  root: HTMLElement,
  target: EventTarget | null
): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null
  for (
    let current: Element | null = target;
    current && current !== root;
    current = current.parentElement
  ) {
    if (
      current instanceof HTMLAnchorElement &&
      current.getAttribute('data-inline-content-type') === 'link'
    ) {
      return current
    }
  }
  return null
}

function bindEditorAnchorTriggers(
  element: HTMLElement,
  extension: LinkExtension,
  instance: HoverCardInstance,
  isBlocked: () => boolean,
  onSelectLink: (link: Link) => void
) {
  const slot = hoverCard.slots.trigger
  // Reuse two alternating trigger parts so moving directly between links hands
  // off cleanly without mutating ProseMirror-owned <a> DOM or leaking parts.
  const triggerParts = [
    instance.part('trigger', { id: `${instance.id}-link-0` }),
    instance.part('trigger', { id: `${instance.id}-link-1` }),
  ] as const
  let activeAnchor: HTMLAnchorElement | null = null
  let activeSlot: 0 | 1 | null = null
  let unbindTrigger: (() => void) | undefined

  const activate = (anchor: HTMLAnchorElement) => {
    if (activeAnchor === anchor && activeSlot !== null) return triggerParts[activeSlot]
    unbindTrigger?.()
    activeSlot = activeSlot === 0 ? 1 : 0
    const part = triggerParts[activeSlot]
    part.el = anchor
    activeAnchor = anchor
    unbindTrigger = slot.bind?.(anchor, part) || undefined
    return part
  }

  const selectAnchor = (anchor: HTMLAnchorElement) => {
    const hovered = extension.getLinkAtElement(anchor)
    if (!hovered) return null
    onSelectLink({
      url: hovered.mark.attrs.href,
      text: hovered.text,
      range: hovered.range,
      element: anchor,
    })
    return activate(anchor)
  }

  const enter = (event: PointerEvent) => {
    if (isBlocked()) return
    const anchor = resolveEditorAnchor(element, event.target)
    if (!anchor) return
    if (event.target !== anchor && anchor === activeAnchor) return
    const part = selectAnchor(anchor)
    if (part) slot.on?.pointerenter?.(event, part)
  }
  const leave = (event: PointerEvent) => {
    if (isBlocked() || activeSlot === null || event.target !== activeAnchor) return
    slot.on?.pointerleave?.(event, triggerParts[activeSlot])
  }
  const focus = (event: FocusEvent) => {
    if (isBlocked()) return
    const anchor = resolveEditorAnchor(element, event.target)
    if (!anchor) return
    if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return
    const part = selectAnchor(anchor)
    if (part) slot.on?.focusin?.(event, part)
  }
  const blur = (event: FocusEvent) => {
    if (isBlocked() || activeSlot === null || !activeAnchor) return
    const anchor = resolveEditorAnchor(element, event.target)
    if (anchor !== activeAnchor) return
    if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return
    slot.on?.focusout?.(event, triggerParts[activeSlot])
  }
  const keydown = (event: KeyboardEvent) => {
    if (isBlocked() || activeSlot === null || !activeAnchor) return
    const anchor = resolveEditorAnchor(element, event.target)
    if (anchor !== activeAnchor) return
    slot.on?.keydown?.(event, triggerParts[activeSlot])
  }

  element.addEventListener('pointerenter', enter, true)
  element.addEventListener('pointerleave', leave, true)
  element.addEventListener('focusin', focus)
  element.addEventListener('focusout', blur)
  element.addEventListener('keydown', keydown)
  return () => {
    element.removeEventListener('pointerenter', enter, true)
    element.removeEventListener('pointerleave', leave, true)
    element.removeEventListener('focusin', focus)
    element.removeEventListener('focusout', blur)
    element.removeEventListener('keydown', keydown)
    instance.api.internal.hover?.clear()
    instance.api.internal.focus?.clear()
    unbindTrigger?.()
    activeAnchor = null
    activeSlot = null
    for (const part of triggerParts) part.el = undefined
  }
}

export function BlockNoteSdkLinkToolbar() {
  const editor = useBlockNoteEditor()
  const extension = useExtension(LinkToolbarExtension)
  const [anchorBox] = useState(createLinkAnchorBox)
  const [link, setLink] = useState<Link>()
  const linkRef = useRef<Link | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const selectionOpenRef = useRef(false)
  const frozenRef = useRef(false)
  const popupRef = useBlockNoteSdkPopupRef()
  const freeze = useCallback((value: boolean) => {
    frozenRef.current = value
  }, [])
  const updateLinkState = useCallback(
    (next: Link | undefined) => {
      const previousElement = linkRef.current?.element
      linkRef.current = next
      anchorBox.setElement(next?.element)
      setLink(current => (sameLink(current, next) ? current : next))
      return previousElement
    },
    [anchorBox]
  )
  const setToolbarOpen = useCallback((next: boolean) => {
    if (!next) selectionOpenRef.current = false
    setOpen(next)
  }, [])
  const handle = usePrimitive(hoverCard, {
    open,
    delay: 250,
    closeDelay: 250,
    onOpenChange: (next, details) => {
      if (frozenRef.current || (selectionOpenRef.current && details.reason === 'trigger-hover')) {
        details.cancel()
        return
      }
      if (next) {
        const target = linkRef.current
        const liveLink =
          target && target.element.isConnected
            ? extension.getLinkAtElement(target.element)
            : undefined
        if (!target || !liveLink) {
          updateLinkState(undefined)
          details.cancel()
          return
        }
        updateLinkState({
          url: liveLink.mark.attrs.href,
          text: liveLink.text,
          range: liveLink.range,
          element: target.element,
        })
      } else {
        selectionOpenRef.current = false
        if (details.reason === 'escape-key') editor.focus()
      }
      setOpen(next)
    },
  })
  const setLinkIfChanged = useCallback(
    (next: Link | undefined) => {
      const previousElement = updateLinkState(next)
      if (next && next.element !== previousElement) {
        handle.instance.api.internal.popup.place()
      }
    },
    [handle.instance, updateLinkState]
  )
  const bindSelection = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node) return
      let lastState: unknown
      const update = () => {
        if (frozenRef.current) return
        const state = editor.prosemirrorState
        if (state === lastState) return
        lastState = state
        const selected = extension.getLinkAtSelection()
        const anchor = selected && extension.getLinkElementAtPos(selected.range.from)
        const isSelected = Boolean(selected && anchor)
        selectionOpenRef.current = isSelected
        handle.instance.api.internal.hover?.clear()
        handle.instance.api.internal.focus?.clear()
        setOpen(isSelected)
        setLinkIfChanged(
          selected && anchor
            ? {
                url: selected.mark.attrs.href,
                text: selected.text,
                range: selected.range,
                element: anchor,
              }
            : undefined
        )
      }
      const offChange = editor.onChange(update)
      const offSelection = editor.onSelectionChange(update)
      return () => {
        offChange()
        offSelection()
      }
    },
    [editor, extension, handle.instance, setLinkIfChanged]
  )
  const bindAnchors = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node) return
      let unbind: (() => void) | undefined
      let boundRoot: HTMLElement | null = null
      const detach = () => {
        unbind?.()
        unbind = undefined
        boundRoot = null
        linkRef.current = undefined
        anchorBox.setElement(undefined)
      }
      const sync = () => {
        const nextRoot = editor.domElement ?? null
        if (nextRoot === boundRoot) return
        detach()
        if (!nextRoot) return
        boundRoot = nextRoot
        // Delegate hover/focus on the live editor root without mutating ProseMirror DOM.
        unbind = bindEditorAnchorTriggers(
          nextRoot,
          extension,
          handle.instance,
          () => selectionOpenRef.current || frozenRef.current,
          setLinkIfChanged
        )
      }
      sync()
      const offMount = editor.onMount(sync)
      const offUnmount = editor.onUnmount(detach)
      return () => {
        offMount()
        offUnmount()
        detach()
      }
    },
    [anchorBox, editor, extension, handle.instance, setLinkIfChanged]
  )
  // Share this SDK instance with its content; delegated listeners above own link triggers.
  const content = usePart(handle, 'trigger', EMPTY_SLOT_PROPS, {
    render: () => (
      <HoverCardContent
        ref={popupRef}
        container={editor.portalElement}
        anchor={anchorBox.anchor}
        side="top"
        align="start"
        sideOffset={10}
        aria-label={editor.dictionary.link_toolbar.edit.tooltip}
        data-testid="task-description-link-toolbar"
        className="w-max p-1"
      >
        {link && (
          <LinkToolbar
            url={link.url}
            text={link.text}
            range={link.range}
            setToolbarOpen={setToolbarOpen}
            setToolbarPositionFrozen={freeze}
          />
        )}
      </HoverCardContent>
    ),
  })
  return (
    <>
      <span hidden ref={bindSelection} />
      <span hidden ref={bindAnchors} />
      {content}
    </>
  )
}
