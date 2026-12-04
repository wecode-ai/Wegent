// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useId, type ComponentProps, type ReactNode } from 'react'
import { Switch } from '@/components/ui/switch'

export function DocumentSyncSettingRow({
  title,
  description,
  switchProps,
  action,
}: {
  title: string
  description: string
  switchProps: ComponentProps<typeof Switch> & { 'data-testid': string }
  action?: ReactNode
}) {
  const id = useId()
  const switchId = switchProps.id ?? id
  const titleId = `${id}-title`
  const descriptionId = `${id}-description`

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3">
      <div className="min-w-0 space-y-1 pt-2.5">
        <p id={titleId} className="text-sm font-medium leading-6 text-text-primary">
          {title}
        </p>
        <p id={descriptionId} className="text-xs leading-5 text-text-muted">
          {description}
        </p>
        {action}
      </div>
      <label htmlFor={switchId} className="flex h-11 w-11 items-center justify-end">
        <Switch
          {...switchProps}
          id={switchId}
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
        />
      </label>
    </div>
  )
}
