// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Laptop, LoaderCircle } from 'lucide-react'
import { useCallback, useRef } from 'react'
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
  const viewport = useRef<HTMLElement | null>(null)
  const bindViewport = useCallback((section: HTMLElement | null) => {
    if (!section) return
    const panel = section.closest<HTMLElement>('[data-agent-editor-scroll="basics"]')
    if (!panel) return
    viewport.current = panel
    return () => {
      panel.style.removeProperty('--agent-visible-bottom')
      viewport.current = null
    }
  }, [])

  return (
    <section ref={bindViewport} className="space-y-2 text-sm text-text-secondary">
      <h4>{labels.title}</h4>
      <SegmentedControl
        className="md:w-full [&_button]:py-1 [&_button>span]:whitespace-normal [&_button>span]:text-balance"
        label={labels.title}
        value={value}
        disabled={busy}
        onChange={next => {
          // Keep the visible part of the page even when the new settings are shorter.
          const panel = viewport.current
          if (panel) {
            const bottom = panel.scrollTop + panel.clientHeight
            panel.style.setProperty('--agent-visible-bottom', `${bottom}px`)
          }
          onChange(next)
        }}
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
          <div className="space-y-2 rounded-lg bg-muted/70 p-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {loadingCapabilities ? (
                <LoaderCircle aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <Laptop aria-hidden="true" className="h-4 w-4 shrink-0" />
              )}
              <span className="font-medium text-text-primary">{labels.devicePreviewTitle}</span>
              <span className="min-w-0 break-words">
                {currentDevice?.name ||
                  (loadingCapabilities
                    ? labels.loadingCapabilities
                    : labels.devicePreviewUnavailable)}
              </span>
            </div>
            {currentDevice && !loadingCapabilities ? (
              <>
                {capabilityItems.length ? (
                  <ul className="flex flex-wrap gap-1.5">
                    {[...new Set(capabilityItems)].map(item => (
                      <li
                        key={item}
                        className="max-w-full break-words rounded-md bg-background px-2 py-1 text-xs text-text-primary"
                      >
                        {item}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="break-words">{capabilitySummary}</p>
                )}
                <p className="text-xs leading-5">{labels.devicePreviewHint}</p>
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <p className="leading-5" data-testid={`${testIdPrefix}-manual-capability-summary`}>
          {followDisabledHint ?? labels.manualReady}
        </p>
      )}
    </section>
  )
}
