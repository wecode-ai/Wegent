import { InlinePanel } from '../controls/InlinePanel'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useContext, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { TemplateDialog, TemplateDialogFooter } from './TemplateDialog'

/** Reuse the active project dialog for embedded template steps. */
export function TemplatePanel({
  embedded = false,
  footerTarget,
  ...props
}: ComponentProps<typeof TemplateDialog> & {
  embedded?: boolean
  footerTarget?: HTMLElement | null
}) {
  const dialogFooter = useContext(TemplateDialogFooter)
  if (!embedded) return <TemplateDialog {...props} />
  const actions = footerTarget ?? dialogFooter
  return (
    <InlinePanel
      onEscape={() => {
        if (!props.busy) props.onClose()
      }}
      aria-label={props.title}
      className="collaboration-template-detail"
      data-testid="template-inline-detail"
    >
      {props.description && <p className="collaboration-template-muted">{props.description}</p>}
      {props.children}
      {actions ? (
        createPortal(props.footer, actions)
      ) : (
        <footer className="collaboration-template-actions">{props.footer}</footer>
      )}
    </InlinePanel>
  )
}
