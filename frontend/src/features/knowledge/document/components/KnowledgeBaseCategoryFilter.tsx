// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

export type KnowledgeBaseCategory = 'all' | 'document' | 'code'

export function isInKnowledgeBaseCategory(
  kbType: 'notebook' | 'classic' | 'code_wiki' | null | undefined,
  category: KnowledgeBaseCategory
) {
  if (category === 'all') return true
  return category === 'code' ? kbType === 'code_wiki' : kbType !== 'code_wiki'
}

export function KnowledgeBaseCategoryFilter({
  value,
  onValueChange,
  showCode,
  allLabel,
}: {
  value: KnowledgeBaseCategory
  onValueChange: (value: KnowledgeBaseCategory) => void
  showCode: boolean
  allLabel?: string
}) {
  const { t } = useTranslation('knowledge')
  if (!showCode) return null
  const options: KnowledgeBaseCategory[] = ['all', 'document', 'code']

  return (
    <div
      className="flex flex-wrap items-center gap-2"
      role="group"
      aria-label={t('document.knowledgeBase.categoryFilter.label')}
      data-testid="knowledge-category-filter"
    >
      {options.map(option => {
        const isActive = value === option
        return (
          <Button
            key={option}
            type="button"
            variant={isActive ? 'primary' : 'outline'}
            aria-pressed={isActive}
            data-testid={`knowledge-category-${option}-filter`}
            className="h-11 min-w-[44px] px-4 lg:h-9"
            onClick={() => onValueChange(option)}
          >
            {option === 'all' && allLabel
              ? allLabel
              : t(`document.knowledgeBase.categoryFilter.${option}`)}
          </Button>
        )
      })}
    </div>
  )
}
