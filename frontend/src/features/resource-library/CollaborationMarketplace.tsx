// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import type { ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { CollaborationTheme, useDocumentTheme } from '@wegent/collaboration/theme'
import '@wegent/collaboration/styles.css'
import { useTranslation } from '@/hooks/useTranslation'
import { ResourceTypeFilter } from './components/ResourceTypeFilter'

export function CollaborationMarketplace({
  type,
  children,
}: {
  type: 'template' | 'workbench'
  children: ReactNode
}) {
  const { t } = useTranslation('resource-library')
  const router = useRouter()
  const pathname = usePathname()
  const theme = useDocumentTheme()
  return (
    <main
      className="h-full overflow-y-auto bg-base text-text-primary"
      data-testid={`resource-library-${type}-marketplace`}
    >
      <div className="mx-auto w-full max-w-[1600px] px-4 pb-8 pt-5 sm:px-6 lg:px-8">
        <header className="mb-5">
          <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
          <p className="mt-1 text-sm text-text-secondary">
            {t(type === 'workbench' ? 'workbench_description' : 'template_description')}
          </p>
        </header>
        <ResourceTypeFilter
          value={type}
          filters={['agent', 'skill', 'mcp']}
          marketLabels
          onValueChange={value => router.replace(`${pathname}?type=${value}`, { scroll: false })}
        />
        <CollaborationTheme mode={theme}>{children}</CollaborationTheme>
      </div>
    </main>
  )
}
