// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from 'react'
import { PanelLeft } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import { Tooltip } from '../controls/Tooltip'

export interface CollaborationSidebarControlValue {
  collapsed: boolean
  collapseLabel: string
  expandLabel: string
  onCollapse?(): void
  onExpand?(): void
}

export const CollaborationSidebarControlContext =
  createContext<CollaborationSidebarControlValue | null>(null)

export function useCollaborationSidebarControl() {
  return useContext(CollaborationSidebarControlContext)
}

export function CollaborationSidebarToggleButton({
  collapsed,
  label,
  onClick,
  testId,
  className,
}: {
  collapsed: boolean
  label: string
  onClick(): void
  testId: string
  className?: string
}) {
  return (
    <Tooltip label={label} side="bottom" align={collapsed ? 'start' : 'end'}>
      <ControlButton
        variant="unstyled"
        type="button"
        className={`collaboration-sidebar-action shrink-0${className ? ` ${className}` : ''}`}
        data-sidebar-toggle
        data-testid={testId}
        aria-label={label}
        aria-expanded={!collapsed}
        onClick={onClick}
      >
        <PanelLeft aria-hidden="true" />
      </ControlButton>
    </Tooltip>
  )
}

export function CollaborationCollapsedSidebarControl({ className }: { className?: string }) {
  const sidebarControl = useCollaborationSidebarControl()
  if (!sidebarControl?.collapsed || !sidebarControl.onExpand) return null
  return (
    <CollaborationSidebarToggleButton
      collapsed
      label={sidebarControl.expandLabel}
      onClick={sidebarControl.onExpand}
      testId="collaboration-expand-sidebar"
      className={className}
    />
  )
}
