// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ChevronLeft, ChevronRight } from 'lucide-react'
import { IconButton } from './IconButton'
export function ListPagination({
  page,
  pages,
  testId,
  navigation,
  openPage,
}: {
  page: number
  pages: number
  testId: string
  navigation: { previous: string; next: string }
  openPage(index: number): void
}) {
  if (pages < 2) return null
  return (
    <div className="mt-3 flex items-center justify-end gap-2">
      <IconButton
        type="button"
        aria-label={navigation.previous}
        disabled={!page}
        showTooltip={page > 0}
        data-testid={testId + '-previous'}
        onClick={() => openPage(page - 1)}
      >
        <ChevronLeft aria-hidden="true" />
      </IconButton>
      <span className="text-sm text-text-secondary" aria-live="polite">
        {page + 1} / {pages}
      </span>
      <IconButton
        type="button"
        aria-label={navigation.next}
        disabled={page + 1 === pages}
        showTooltip={page + 1 < pages}
        data-testid={testId + '-next'}
        onClick={() => openPage(page + 1)}
      >
        <ChevronRight aria-hidden="true" />
      </IconButton>
    </div>
  )
}
