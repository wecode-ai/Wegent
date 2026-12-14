// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useTranslation } from '@/hooks/useTranslation'
import { DocumentSyncSettingRow } from './DocumentSyncSettingRow'

export function DingtalkAutoSyncSetting({
  checked,
  onCheckedChange,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const { t } = useTranslation('knowledge')

  return (
    <DocumentSyncSettingRow
      title={t('document.dingtalkAutoSync.label')}
      description={t('document.dingtalkAutoSync.description')}
      switchProps={{
        id: 'knowledge-dingtalk-auto-sync',
        'data-testid': 'knowledge-dingtalk-auto-sync',
        checked,
        onCheckedChange,
      }}
    />
  )
}
