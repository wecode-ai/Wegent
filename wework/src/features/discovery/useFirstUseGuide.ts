import {
  useDOMEvent,
  useIntersectionEvent,
  useMutationEvent,
} from '@wegent/collaboration/dom-events'
import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react'

function claimFirstUse(key: string) {
  try {
    if (localStorage.getItem(key) === 'seen') return false
    localStorage.setItem(key, 'seen')
  } catch {
    // Without a durable claim, keep the guide manual to avoid repeated interruptions.
    return false
  }
  return true
}

export interface FirstUseSession {
  decision: boolean | undefined
  setDecision: Dispatch<SetStateAction<boolean | undefined>>
}

// Keep the decision pending while eligibility is unknown. Once visible, remember
// both outcomes so clearing existing data cannot turn a returning user into a new one.
export function useFirstUseGuide(
  key: string,
  { decision, setDecision }: FirstUseSession,
  shouldOpen: (() => boolean) | undefined
) {
  const target = useRef<HTMLDivElement>(null)
  const pending = decision === undefined
  const expanded = decision === true
  const enabled = shouldOpen !== undefined && pending
  const intersecting = useRef<Element | null>(null)
  const showWhenAvailable = useCallback(() => {
    const node = target.current
    if (
      !shouldOpen ||
      !node ||
      node !== intersecting.current ||
      node.ownerDocument.hidden ||
      node.closest('[data-collaboration-modal-open], [inert], [hidden], [aria-hidden="true"]')
    )
      return
    intersecting.current = null
    const first = claimFirstUse(key) && shouldOpen()
    setDecision(current => current ?? first)
  }, [key, shouldOpen, setDecision])
  const onVisible = useCallback<IntersectionObserverCallback>(
    entries => {
      intersecting.current = entries.at(-1)?.isIntersecting ? target.current : null
      showWhenAvailable()
    },
    [showWhenAvailable]
  )
  useIntersectionEvent(target, onVisible, { enabled })
  useDOMEvent('document', 'visibilitychange', showWhenAvailable, { enabled })
  useMutationEvent(target, showWhenAvailable, {
    enabled,
    ancestorAttributeFilter: ['data-collaboration-modal-open', 'inert', 'hidden', 'aria-hidden'],
  })
  const choose = (open: boolean) => {
    intersecting.current = null
    if (pending) claimFirstUse(key)
    setDecision(open)
  }
  return {
    expanded,
    target,
    toggle: () => choose(!expanded),
    dismissPending: pending ? () => choose(false) : undefined,
  }
}
