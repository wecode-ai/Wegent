// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Laptop, LoaderCircle } from 'lucide-react'
import { SegmentedControl } from '../controls/SegmentedControl'
import type { UnifiedAgentCapabilityMode } from './types'

export interface AgentCapabilityModeLabels {
  devicePreviewHint: string
  devicePreviewTitle: string
  devicePreviewUnavailable: string
  followDescription: string
  followTitle: string
  loadingCapabilities: string
  manualDescription: string
  manualReady: string
  manualTitle: string
  title: string
}

export function AgentCapabilityModeSelector({
  busy,
  capabilityItems = [],
  capabilitySummary,
  currentDevice,
  followDisabledHint,
  labels,
  loadingCapabilities = false,
  onChange,
  testIdPrefix,
  value,
}: {
  busy: boolean
  capabilityItems?: string[]
  capabilitySummary?: string
  currentDevice?: { id: string; name: string } | null
  followDisabledHint?: string
  labels: AgentCapabilityModeLabels
  loadingCapabilities?: boolean
  onChange(value: UnifiedAgentCapabilityMode): void
  testIdPrefix: string
  value: UnifiedAgentCapabilityMode
}) {
  return (
    <section className="space-y-2 text-sm text-text-secondary">
      <h4>{labels.title}</h4>
      <SegmentedControl
        className="md:w-full"
        label={labels.title}
        value={value}
        disabled={busy}
        onChange={onChange}
        options={[
          {
            value: 'follow_device',
            label: labels.followTitle,
            title: followDisabledHint ?? labels.followDescription,
            disabled: Boolean(followDisabledHint),
            testId: `${testIdPrefix}-capability-mode-follow`,
          },
          {
            value: 'manual',
            label: labels.manualTitle,
            title: labels.manualDescription,
            testId: `${testIdPrefix}-capability-mode-manual`,
          },
        ]}
      />
      {value === 'follow_device' ? (
        <div className="space-y-2" data-testid={`${testIdPrefix}-device-capability-preview`}>
          <p className="leading-5">{labels.followDescription}</p>
          <div className="flex items-center gap-2">
            {loadingCapabilities ? (
              <LoaderCircle aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
            ) : (
              <Laptop aria-hidden="true" className="h-4 w-4 shrink-0" />
            )}
            <span className="shrink-0 font-medium text-text-primary">
              {labels.devicePreviewTitle}
            </span>
            <span className="min-w-0 break-words">
              {currentDevice?.name ||
                (loadingCapabilities
                  ? labels.loadingCapabilities
                  : labels.devicePreviewUnavailable)}
            </span>
          </div>
          {currentDevice && !loadingCapabilities ? (
            <>
              <p className="break-words">{capabilityItems.join(' · ') || capabilitySummary}</p>
              <p className="text-xs leading-5">{labels.devicePreviewHint}</p>
            </>
          ) : null}
        </div>
      ) : (
        <p className="leading-5" data-testid={`${testIdPrefix}-manual-capability-summary`}>
          {followDisabledHint ?? labels.manualReady}
        </p>
      )}
    </section>
  )
}
