import { useRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react'
import { Button as ControlButton } from '../markdown/Button'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { useCollaborationLink } from '../platform/CollaborationPageNavigation'
import type { CollaborationIssue, CollaborationProject } from '../types'

const interactiveElement =
  'button, a[href], input, select, textarea, label, summary, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [contenteditable]:not([contenteditable="false"])'

export function IssueOpenControl<Row extends HTMLElement>({
  issue,
  projectStore,
  children,
  buttonProps,
  className,
  testId,
  onOpen,
  onRowClick,
  onRowContextMenu,
  rowClickDisabled,
  renderRow,
}: {
  issue: Pick<CollaborationIssue, 'id' | 'title' | 'can_view_detail'> & {
    cloud_project_id?: string
  }
  projectStore?: CollaborationProject['project_store']
  children: ReactNode
  buttonProps?: Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    'children' | 'className' | 'onClick' | 'type'
  >
  className?: string
  testId?: string
  onOpen?: () => void
  onRowClick?: (event: MouseEvent<Row>) => void
  onRowContextMenu?: (event: MouseEvent<Row>) => void
  rowClickDisabled?: boolean
  renderRow: (
    button: ReactNode,
    events: Pick<React.HTMLAttributes<Row>, 'onClick' | 'onContextMenu'>
  ) => ReactNode
}) {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const link = useCollaborationLink()
  const { onClick, onContextMenu } =
    onOpen && projectStore && issue.can_view_detail !== false && !rowClickDisabled
      ? link(
          () => ({
            issueId: issue.id,
            projectId: issue.cloud_project_id || null,
            collaborationDomain: projectStore === 'local' ? 'local' : 'cloud',
          }),
          issue.title,
          onOpen
        )
      : { onClick: onOpen, onContextMenu: undefined }
  const activateRow = (event: MouseEvent<Row>) => {
    const target = event.target
    // Portals participate in React event propagation without belonging to the row.
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return
    const context = event.type === 'contextmenu'
    if (context) onRowContextMenu?.(event)
    else onRowClick?.(event)
    if (!onClick || rowClickDisabled || buttonProps?.disabled || event.defaultPrevented) return
    const control = target.closest(interactiveElement)
    if (
      control &&
      event.currentTarget.contains(control) &&
      !(context && control === buttonRef.current)
    )
      return
    if (context) {
      onContextMenu?.(event)
      return
    }
    buttonRef.current?.focus({ preventScroll: true })
    onClick(event)
  }
  return renderRow(
    <ControlButton
      variant="unstyled"
      {...buttonProps}
      ref={buttonRef}
      type="button"
      data-testid={testId}
      className={cn(
        'block w-full min-w-0 rounded-sm text-left keyboard:focus-visible:ring-inset',
        onOpen ? 'cursor-pointer' : 'cursor-default',
        className
      )}
      onClick={onClick}
    >
      {children}
    </ControlButton>,
    { onClick: activateRow, onContextMenu: onContextMenu ? activateRow : onRowContextMenu }
  )
}
