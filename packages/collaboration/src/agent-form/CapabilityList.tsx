// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Pencil, Plus, X } from 'lucide-react'
import { IconButton } from '../controls/IconButton'
import { PopoverTrigger } from '../controls/Popover'
import { Button } from '../markdown/Button'
import { Tooltip } from '../controls/Tooltip'

export function CapabilityHeader({
  title,
  count,
  addLabel,
  disabled,
  testId,
  onAdd,
}: {
  title: string
  count: number
  addLabel: string
  disabled: boolean
  testId: string
  onAdd?(): void
}) {
  const button = (
    <Button
      variant="unstyled"
      className="inline-flex min-h-7 items-center gap-1 rounded-md text-sm text-focus hover:underline"
      data-testid={`${testId}-add`}
      disabled={disabled}
      onClick={onAdd}
      type="button"
    >
      <Plus aria-hidden="true" className="h-4 w-4" />
      {addLabel}
    </Button>
  )
  return (
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="flex items-center gap-2 text-base font-medium text-text-primary">
        {title}
        {count > 0 && (
          <span className="rounded-md bg-muted px-1.5 text-xs text-text-secondary">{count}</span>
        )}
      </span>
      {onAdd ? button : <PopoverTrigger render={button} />}
    </div>
  )
}

export function CapabilityItem({
  label,
  disabled,
  testId,
  detail,
  requiredLabel,
  edit,
  removeLabel,
  onRemove,
}: {
  label: string
  disabled: boolean
  testId: string
  detail?: string
  requiredLabel?: string
  edit?: { label: string; onClick(): void }
  removeLabel: string
  onRemove(): void
}) {
  return (
    <span className="flex min-h-8 min-w-0 items-center gap-2 text-sm text-text-primary">
      <Tooltip label={label ?? ''} onlyWhenTruncated="not-full">
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </Tooltip>
      {detail && <span className="text-xs text-text-secondary">{detail}</span>}
      {edit && (
        <IconButton
          aria-label={`${edit.label} ${label}`}
          data-testid={`${testId}-edit`}
          disabled={disabled}
          onClick={edit.onClick}
          type="button"
        >
          <Pencil aria-hidden="true" className="text-text-secondary" />
        </IconButton>
      )}
      {requiredLabel !== undefined ? (
        <span className="shrink-0 text-xs text-text-secondary">{requiredLabel}</span>
      ) : (
        <IconButton
          data-testid={`${testId}-remove`}
          aria-label={`${removeLabel} ${label}`}
          disabled={disabled}
          onClick={onRemove}
          type="button"
        >
          <X aria-hidden="true" className="text-text-secondary" />
        </IconButton>
      )}
    </span>
  )
}
