import { useDocumentEvent } from '@wegent/collaboration/dom-events'
import type { CodeViewHandle } from '@pierre/diffs/react'
import { useCallback, useContext, useMemo, type RefObject } from 'react'
import { RightWorkspacePanelOpenContext } from './rightWorkspacePanelContext'
import { createWorkspaceCodeEditorPort } from './workspaceCodeEditorPort'

export function useWorkspaceCodeEditor(
  path: string,
  hostRef: RefObject<HTMLElement | null>,
  lineStart?: number,
  lineEnd?: number
) {
  const { open, slideOpen } = useContext(RightWorkspacePanelOpenContext)
  const panelInteractive = open && slideOpen
  const port = useMemo(() => createWorkspaceCodeEditorPort(path), [path])
  useDocumentEvent('selectionchange', () => {
    if (hostRef.current?.contains(document.activeElement)) port.publishSelection()
  })
  const bindView = useCallback(
    (view: CodeViewHandle<undefined, undefined>) =>
      port.bindView(view, hostRef.current, lineStart, lineEnd, panelInteractive),
    [hostRef, lineEnd, lineStart, panelInteractive, port]
  )
  return { ...port, bindView }
}
