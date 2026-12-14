// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'

export function CollaborationSectionHeader({
  icon: Icon,
  title,
  actions,
}: {
  icon: LucideIcon
  title: string
  actions?: ReactNode
}) {
  return (
    <header className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2 md:px-5">
      <h1 className="flex min-w-0 items-center gap-2 text-base font-medium">
        <Icon className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
        {title}
      </h1>
      {actions && <div className="ml-auto flex items-center gap-1">{actions}</div>}
    </header>
  )
}
