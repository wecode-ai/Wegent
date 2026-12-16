import { createHistoryGuard, type NavigationHistory } from './history'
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
  const event = new CustomEvent(leaveEvent, {
    detail: request,
    cancelable: true,
  })
  if (window.dispatchEvent(event)) proceed()
}

function historyEntries() {
  return typeof window === 'undefined'
    ? undefined
    : (window as { navigation?: NavigationHistory }).navigation
}

// Project frames and Issue panels in this window share one history.
const guard = createHistoryGuard()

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
    (event) =>
      guard.changed(
        event.navigationType === 'traverse' ? event.from.key : undefined,
      ),
    { enabled: active && dirty },
  )
  useWindowEvent(
    'popstate',
    (event) => {
      if (event.isTrusted && history) void guard.pop(history, event, confirm)
    },
    { capture: true, enabled: active && dirty },
  )

  return {
    dialogs: dialogs.dialogs,
    setDirty(value: boolean) {
      unsaved.current = value
      setDirty(value)
    },
  }
}
