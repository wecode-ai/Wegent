// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState } from 'react'
import { CollaborationTemplatePage, type TemplateRecord } from '@wegent/collaboration/templates'
import { useTranslation } from '@/hooks/useTranslation'
import { CollaborationMarketplace } from './CollaborationMarketplace'
import { useCollaborationTemplates } from './useCollaborationTemplates'
import { TemplateDestinationDialog } from './TemplateDestinationDialog'

export function CollaborationTemplateMarketplace() {
  const { i18n } = useTranslation('resource-library')
  const store = useCollaborationTemplates()
  const [selected, setSelected] = useState<{ scope: string; record: TemplateRecord } | null>(null)
  return (
    <CollaborationMarketplace type="template">
      {store && (
        <>
          <CollaborationTemplatePage
            key={store.library.scope}
            store={store}
            locale={i18n.language.startsWith('zh') ? 'zh-CN' : 'en'}
            mode="marketplace"
            onUse={record => setSelected({ scope: store.library.scope, record })}
          />
          {selected?.scope === store.library.scope && (
            <TemplateDestinationDialog
              key={`destination:${store.library.scope}`}
              record={selected.record}
              ownerId={store.library.ownerId}
              locale={i18n.language.startsWith('zh') ? 'zh-CN' : 'en'}
              onClose={() => setSelected(null)}
            />
          )}
        </>
      )}
    </CollaborationMarketplace>
  )
}
