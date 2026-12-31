import type { SyntheticEvent } from 'react'
import { deferRuntimeDiagnostic } from '@/lib/runtime-create-diagnostics'

// Capture only control categories. Origins, labels, page content and document IDs stay private.
function control(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return 'other'
  const id = target.dataset.testid
  if (id === 'workspace-browser-more-button') return 'menu'
  if (id === 'browser-permissions-dialog') return 'dialog'
  if (id === 'browser-permissions-dialog-close') return 'close'
  if (id?.startsWith('browser-rule-'))
    return target.getAttribute('role') === 'option' ? 'option' : 'rule'
  return 'other'
}

export function tracePermissionDialog(
  event:
    | 'attach'
    | 'detach'
    | 'close-request'
    | 'invalidate-attempt'
    | 'choice-request'
    | 'interaction',
  details: Record<string, boolean | string | null> = {}
) {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return
  deferRuntimeDiagnostic('browser-permissions-' + event, {
    focus: control(document.activeElement),
    ...details,
  })
}

function recordInteraction(event: SyntheticEvent) {
  const target = event.target
  tracePermissionDialog('interaction', {
    type: event.type,
    target: target === event.currentTarget ? 'backdrop' : control(target),
    expanded:
      target instanceof HTMLElement && target.hasAttribute('aria-expanded')
        ? target.getAttribute('aria-expanded') === 'true'
        : null,
  })
}

export const permissionDialogEvents = {
  ref: (node: HTMLDivElement | null) => tracePermissionDialog(node ? 'attach' : 'detach'),
  onClickCapture: recordInteraction,
  onFocusCapture: recordInteraction,
  onBlurCapture: recordInteraction,
}
