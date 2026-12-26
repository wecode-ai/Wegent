// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useTranslation } from '@/hooks/useTranslation'
import SettingsShell from '@/features/settings/components/SettingsShell'
import OAuthClientManagement from '@/features/settings/components/OAuthClientManagement'

export default function DeveloperCenter() {
  const { t } = useTranslation('settings')
  return (
    <SettingsShell title={t('common:navigation.developerCenter')}>
      <div className="mx-auto max-w-5xl">
        <OAuthClientManagement />
      </div>
    </SettingsShell>
  )
}
