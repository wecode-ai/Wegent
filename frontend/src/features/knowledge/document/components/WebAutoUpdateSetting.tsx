// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Switch } from '@/components/ui/switch'
import { SimpleConfigRow } from '@/features/settings/components/team-edit/SimpleConfigLayout'
import { useTranslation } from '@/hooks/useTranslation'

export function WebAutoUpdateSetting({
  checked,
  onCheckedChange,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const { t } = useTranslation('knowledge')

  return (
    <SimpleConfigRow
      label={t('document.webAutoUpdate.label')}
      description={t('document.webAutoUpdate.description')}
    >
      <label
        htmlFor="knowledge-web-auto-update"
        className="flex min-h-11 min-w-11 items-center justify-end"
      >
        <Switch
          id="knowledge-web-auto-update"
          aria-label={t('document.webAutoUpdate.label')}
          data-testid="knowledge-web-auto-update"
          checked={checked}
          onCheckedChange={onCheckedChange}
        />
      </label>
    </SimpleConfigRow>
  )
}
