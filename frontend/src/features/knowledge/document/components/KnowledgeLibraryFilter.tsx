// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

'use client'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeLevel } from '@/types/knowledge'

export function KnowledgeLibraryFilter({
  personalCount,
  organizationCount,
  companyCount,
  value,
  onValueChange,
  mobile,
}: {
  personalCount: number
  organizationCount: number
  companyCount: number
  value: KnowledgeLevel | null
  onValueChange: (value: KnowledgeLevel | null) => void
  mobile: boolean
}) {
  const { t } = useTranslation('knowledge')
  const levels: { id: KnowledgeLevel; displayName: string; kbCount: number }[] = [
    {
      id: 'personal',
      displayName: t('document.navigation.personalOwnership'),
      kbCount: personalCount,
    },
    {
      id: 'organization',
      displayName: t('document.navigation.organizationLevel'),
      kbCount: organizationCount,
    },
    {
      id: 'company',
      displayName: t('document.navigation.companyOwnership'),
      kbCount: companyCount,
    },
  ]
  const selected = levels.find(level => level.id === value)

  return (
    <Select
      value={value ?? 'all'}
      onValueChange={next => onValueChange(levels.find(level => level.id === next)?.id ?? null)}
    >
      <SelectTrigger
        aria-label={t('document.navigation.libraryFilter')}
        data-testid="knowledge-team-filter"
        className={`${mobile ? 'min-h-11 min-w-11 w-full' : 'h-9 w-64'} max-w-full bg-base font-normal`}
      >
        <SelectValue>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="truncate">
              {selected?.displayName ?? t('document.navigation.libraryFilter')}
            </span>
            {selected && (
              <span className="ml-auto text-xs tabular-nums text-text-muted">
                {selected.kbCount}
              </span>
            )}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent aria-label={t('document.navigation.libraryFilter')}>
        <SelectItem
          value="all"
          data-testid="knowledge-team-option-all"
          data-current={value === null}
          className="min-h-11"
        >
          {t('document.navigation.anyScope')}
        </SelectItem>
        {levels.map(level => (
          <SelectItem
            key={level.id}
            value={level.id}
            data-testid={`knowledge-space-option-${level.id}`}
            data-current={value === level.id}
            className="min-h-11"
          >
            <span className="flex items-center gap-2">
              <span>{level.displayName}</span>
              <span
                className="text-xs tabular-nums text-text-muted"
                data-testid={`knowledge-space-count-${level.id}`}
              >
                {level.kbCount}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
