// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useMemo } from 'react'
import { WorkbenchPublisher } from '@wegent/collaboration/project-workbench'
import { apiClient } from '@/apis/client'
import { useUser } from '@/features/common/UserContext'
import { webWorkbenchRequest } from '@/features/collaboration/webWorkbenchRequest'
import { useTranslation } from '@/hooks/useTranslation'
import { CollaborationMarketplace } from './CollaborationMarketplace'

export default function WorkbenchMarketplace() {
  const { i18n } = useTranslation('resource-library')
  const { user } = useUser()
  const accountScope = String(apiClient.getCacheScope())
  const request = useMemo(() => webWorkbenchRequest(accountScope), [accountScope])

  return (
    <CollaborationMarketplace type="workbench">
      {user && (
        <WorkbenchPublisher
          key={JSON.stringify([accountScope, user.id])}
          request={request}
          locale={i18n.language.startsWith('zh') ? 'zh-CN' : 'en'}
          inline
        />
      )}
    </CollaborationMarketplace>
  )
}
