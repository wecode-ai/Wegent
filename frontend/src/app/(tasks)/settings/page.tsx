// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Suspense, useMemo } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import SettingsShell from '@/features/settings/components/SettingsShell'
import { SettingsTabNav, SettingsTabId } from '@/features/settings/components/SettingsTabNav'
import IntegrationsPage from '@/features/settings/components/IntegrationsPage'
import NotificationSettings from '@/features/settings/components/NotificationSettings'
import { GroupManager } from '@/features/settings/components/groups/GroupManager'
import ApiKeyList from '@/features/settings/components/ApiKeyList'
import { AuthorizedApps } from '@/features/settings/components/ModelDelegation'
import { PetSettings } from '@/features/pet/components/PetSettings'
import { useTranslation } from '@/hooks/useTranslation'
const settingsTabs = new Set<SettingsTabId>([
  'general',
  'integrations',
  'api-keys',
  'authorized-apps',
  'group-manager',
  'pet',
])

function normalizeSettingsTab(tab: string | null): SettingsTabId {
  if (tab && settingsTabs.has(tab as SettingsTabId)) {
    return tab as SettingsTabId
  }
  return 'general'
}

function SettingsContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t } = useTranslation()

  const activeTab = normalizeSettingsTab(searchParams.get('tab'))
  // Handle tab change
  const handleTabChange = (tab: SettingsTabId) => {
    router.replace(`?tab=${tab}`)
  }

  // Render content based on active tab
  const currentComponent = useMemo(() => {
    switch (activeTab) {
      case 'group-manager':
        return <GroupManager />
      case 'integrations':
        return <IntegrationsPage />
      case 'general':
        return <NotificationSettings />
      case 'api-keys':
        return <ApiKeyList />
      case 'authorized-apps':
        return <AuthorizedApps />
      case 'pet':
        return <PetSettings />
      default:
        return <NotificationSettings />
    }
  }, [activeTab])
  return (
    <SettingsShell
      title={t('common:settings.title')}
      navigation={<SettingsTabNav activeTab={activeTab} onTabChange={handleTabChange} />}
    >
      {currentComponent}
    </SettingsShell>
  )
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <SettingsContent />
    </Suspense>
  )
}
