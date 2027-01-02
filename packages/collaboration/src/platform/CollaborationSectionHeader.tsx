// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ChevronRight, type LucideIcon } from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import { Button } from '../markdown/Button'
import styles from './CollaborationSection.module.css'
import { Tooltip } from '../controls/Tooltip'
import { CollaborationCollapsedSidebarControl } from './CollaborationSidebarControl'

interface ParentLink {
  label: ReactNode
  backLabel?: string
  icon: LucideIcon
  testId: string
  onBack(): void
  disabled?: boolean
  buttonRef?: Ref<HTMLButtonElement>
}

export function CollaborationParentLink({
  icon: Icon,
  label,
  backLabel,
  testId,
  onBack,
  disabled,
  buttonRef,
}: ParentLink) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-text-secondary">
      <Button
        ref={buttonRef}
        aria-label={backLabel}
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-1.5 min-w-11 gap-1.5 md:min-w-0 px-1.5 font-normal text-text-secondary"
        data-testid={testId}
        onClick={onBack}
        disabled={disabled}
      >
        <Icon aria-hidden="true" />
        <span className="truncate">{label}</span>
      </Button>
      <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
    </span>
  )
}

export function CollaborationSectionHeader({
  icon: Icon,
  parent,
  title,
  children,
  actions,
  className,
}: {
  icon: LucideIcon
  className?: string
  parent?: ParentLink
  title: string
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header
      className={`flex shrink-0 flex-wrap items-center border-b border-border ${styles.header} ${className ?? ''}`}
    >
      <div className="flex min-w-0 max-w-full items-center gap-2 text-base font-medium">
        <CollaborationCollapsedSidebarControl />
        {parent ? (
          <CollaborationParentLink {...parent} />
        ) : (
          <Icon className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
        )}
        {parent ? (
          <Tooltip label={title ?? ''} onlyWhenTruncated="not-full">
            <span aria-current="page" className="truncate">
              {title}
            </span>
          </Tooltip>
        ) : (
          <h1 className="truncate text-base font-medium">{title}</h1>
        )}
      </div>
      {children}
      {actions && (
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-1 text-base">
          {actions}
        </div>
      )}
    </header>
  )
}
