// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useState } from 'react'
import { getWebAutoUpdate, setWebAutoUpdate } from '@/apis/knowledge'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { DocumentSyncSettingRow } from './DocumentSyncSettingRow'

export function WebAutoUpdateSetting({ knowledgeBaseId }: { knowledgeBaseId: number }) {
  const { t } = useTranslation('knowledge')
  const [checked, setChecked] = useState(false)
  const [pending, setPending] = useState(true)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    setPending(true)
    setFailed(false)
    getWebAutoUpdate(knowledgeBaseId)
      .then(result => {
        if (active) setChecked(result.enabled)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
      .finally(() => {
        if (active) setPending(false)
      })
    return () => {
      active = false
    }
  }, [knowledgeBaseId, reload])

  async function update(enabled: boolean) {
    setPending(true)
    setFailed(false)
    try {
      const result = await setWebAutoUpdate(knowledgeBaseId, enabled)
      setChecked(result.enabled)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <DocumentSyncSettingRow
      title={t('document.webAutoUpdate.label')}
      description={t('document.webAutoUpdate.description')}
      switchProps={{
        'data-testid': 'knowledge-web-auto-update',
        checked,
        disabled: pending || failed,
        onCheckedChange: update,
      }}
      action={
        failed && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 whitespace-normal"
            onClick={() => setReload(value => value + 1)}
            data-testid="knowledge-web-auto-update-retry"
          >
            {t('document.webAutoUpdate.retry')}
          </Button>
        )
      }
    />
  )
}
