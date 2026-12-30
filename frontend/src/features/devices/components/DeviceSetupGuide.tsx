// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState } from 'react'
import { Cloud, Monitor, Server } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/hooks/useTranslation'
import { LocalExecutorGuide } from './LocalExecutorGuide'
import { CloudDeviceCreateSection } from './CloudDeviceCreateSection'

export interface DeviceSetupGuideProps {
  backendUrl: string
  authToken: string
  guideUrl?: string
}

const deviceTypes = [
  { type: 'local', label: 'local_device', icon: Monitor },
  { type: 'remote', label: 'remote_device', icon: Server },
  { type: 'cloud', label: 'cloud_device', icon: Cloud },
] as const

type DeviceType = (typeof deviceTypes)[number]['type']

export function DeviceSetupGuide({ backendUrl, authToken, guideUrl }: DeviceSetupGuideProps) {
  const { t } = useTranslation('devices')
  const [deviceType, setDeviceType] = useState<DeviceType>('local')

  return (
    <div className="bg-surface border border-border rounded-lg overflow-hidden">
      <div className="flex flex-wrap gap-2 px-4 pt-4 border-b border-border sm:px-6">
        {deviceTypes.map(({ type, label, icon: Icon }) => (
          <button
            key={type}
            type="button"
            data-testid={`${type}-device-setup-tab`}
            aria-pressed={deviceType === type}
            onClick={() => setDeviceType(type)}
            className={cn(
              'relative flex min-h-11 items-center gap-2 px-4 py-3 text-sm font-medium transition-colors',
              deviceType === type ? 'text-primary' : 'text-text-muted hover:text-text-secondary'
            )}
          >
            <Icon className="w-4 h-4" />
            {t(label)}
            {type === 'local' && (
              <span className="px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded-full">
                {t('recommended')}
              </span>
            )}
            {deviceType === type && (
              <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary" />
            )}
          </button>
        ))}
      </div>

      {/* Content Area */}
      <div className="p-6">
        {deviceType === 'local' && (
          <LocalExecutorGuide backendUrl={backendUrl} authToken={authToken} guideUrl={guideUrl} />
        )}
        {deviceType === 'remote' && (
          <div className="space-y-3 text-sm leading-6">
            <p>{t('remote_docker_setup')}</p>
            <p className="rounded-md bg-background px-3 py-2">
              {t('remote_docker_version_notice')}
            </p>
          </div>
        )}
        {deviceType === 'cloud' && <CloudDeviceCreateSection />}
      </div>
    </div>
  )
}
