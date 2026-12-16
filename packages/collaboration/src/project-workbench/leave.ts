import { useRef, useState } from 'react'
import { useDOMEvent, useWindowEvent } from '../dom-events'
import { useDialogRequests } from '../controls/useDialogRequests'
import { dialogLabels, messages } from './messages'

const leaveEvent = 'wegent:workbench-before-leave'
interface Request {
  projectId: string
  issueId?: string
  proceed: () => void
}

// Keep navigation synchronous for projects without unsaved work.
export function leaveWorkbench(
  projectId: string | undefined,
  proceed: () => void,
  issueId?: string,
) {
  if (!projectId || typeof window === 'undefined') return proceed()
  const request: Request = { projectId, issueId, proceed }
  const event = new CustomEvent(leaveEvent, { detail: request, cancelable: true })
  if (window.dispatchEvent(event)) proceed()
}

interface NavigationHistory extends EventTarget {
  currentEntry?: { key: string }
  traverseTo(key: string): { finished: Promise<unknown> }
}

function historyEntries() {
  return typeof window === 'undefined'
    ? undefined
    : (window as { navigation?: NavigationHistory }).navigation
}

export function useWorkbenchLeave(
  projectId: string,
  locale: string,
  active: boolean,
  failed: boolean,
  issueId?: string,
) {
  const labels = messages(locale)
  const dialogs = useDialogRequests(dialogLabels(labels))
  const [dirty, setDirty] = useState(false)
  const unsaved = useRef(false)
  const pending = useRef(false)
  const entry = useRef<string | undefined>(undefined)
  const history = historyEntries()
  const confirm = async (proceed: () => void) => {
    if (pending.current) return
    pending.current = true
    const approved = await dialogs.confirm(labels.closed)
    pending.current = false
    if (!approved) return
    // Closing a drawer can synchronously navigate its project. Avoid a second
    // prompt, but keep protecting the frame if another guard cancels the exit.
    unsaved.current = false
    try {
      proceed()
    } finally {
      unsaved.current = true
    }
  }
  useDOMEvent<CustomEvent<Request>>(
    'window',
    leaveEvent,
    (event) => {
      const { detail } = event
      if (
        event.defaultPrevented ||
        !unsaved.current ||
        detail.projectId !== projectId ||
        (detail.issueId && detail.issueId !== issueId)
      )
        return
      event.preventDefault()
      void confirm(detail.proceed)
    },
    { enabled: active },
  )

  // All tabs are lost on a full document unload, including background frames.
  useWindowEvent(
    'beforeunload',
    (event) => {
      event.preventDefault()
      event.returnValue = true
    },
    { enabled: dirty && !failed },
  )

  useDOMEvent<Event & { navigationType: string; from: { key: string } }>(
    history ?? null,
    'currententrychange',
    (event) => {
      if (event.navigationType === 'traverse' && !entry.current) entry.current = event.from.key
    },
    { enabled: active && dirty },
  )

  // A history traversal has already committed its URL by popstate. Stop the
  // router from unmounting the frame until the user accepts the traversal.
  useWindowEvent(
    'popstate',
    (event) => {
      if (!event.isTrusted || !entry.current) return
      const previous = entry.current
      entry.current = undefined
      if (!history || history.currentEntry?.key === previous || window.confirm(labels.closed))
        return
      event.stopImmediatePropagation()
      entry.current = previous
      void history.traverseTo(previous).finished.catch(() => {
        entry.current = undefined
      })
    },
    { capture: true, enabled: active && dirty },
  )

  return {
    dialogs: dialogs.dialogs,
    setDirty(value: boolean) {
      unsaved.current = value
      if (!value) entry.current = undefined
      setDirty(value)
    },
  }
}
