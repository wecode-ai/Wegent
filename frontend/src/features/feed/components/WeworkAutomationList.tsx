'use client'

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '@/apis/client'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

interface Arrangement {
  id: string
  version: number
  definition: { name: string; enabled: boolean }
  bindingStatus: 'ready' | 'offline' | 'needs_binding'
  nextRunAt: string | null
}

interface Run {
  id: string
  scheduledFor: string
  status: string
}

const endpoint = '/v1/wework-automations'

export function WeworkAutomationList() {
  const { t } = useTranslation('feed')
  const [items, setItems] = useState<Arrangement[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [historyError, setHistoryError] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const listGeneration = useRef(0)

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const generation = ++listGeneration.current
    try {
      const items: Arrangement[] = []
      let after = 0
      while (!signal?.aborted) {
        const page = await apiClient.get<{ items: Arrangement[]; nextCursor: number | null }>(
          `${endpoint}?after=${after}`,
          { signal }
        )
        items.push(...page.items)
        if (page.nextCursor == null) break
        after = page.nextCursor
      }
      if (!signal?.aborted && generation === listGeneration.current) {
        setItems(items)
        setError(false)
      }
    } catch {
      if (!signal?.aborted && generation === listGeneration.current) setError(true)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])

  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    void apiClient
      .get<{ items: Run[] }>(`${endpoint}/${encodeURIComponent(selected)}/runs`, {
        signal: controller.signal,
      })
      .then(response => {
        if (!controller.signal.aborted) {
          setHistoryError(false)
          setRuns(response.items)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistoryError(true)
      })
    return () => controller.abort()
  }, [selected, refreshVersion])

  const toggle = async (item: Arrangement) => {
    setBusy(item.id)
    setError(false)
    try {
      const { automation } = await apiClient.post<{ automation: Arrangement }>(
        `${endpoint}/${encodeURIComponent(item.id)}/toggle`,
        { version: item.version, enabled: !item.definition.enabled }
      )
      listGeneration.current++
      setItems(items => items?.map(row => (row.id === item.id ? automation : row)) ?? null)
    } catch {
      setError(true)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="h-full overflow-auto p-4" aria-label={t('wework_automations')}>
      <div className="mb-3 flex justify-end">
        <Button
          data-testid="wework-arrangements-refresh"
          size="sm"
          variant="outline"
          onClick={() => {
            void refresh()
            setRefreshVersion(version => version + 1)
          }}
        >
          {t('wework_automations_refresh')}
        </Button>
      </div>
      {(error || historyError) && <p role="alert">{t('wework_automations_error')}</p>}
      {!error && items === null && <p role="status">{t('wework_automations_loading')}</p>}
      {items?.length === 0 && <p>{t('wework_automations_empty')}</p>}
      <ul className="space-y-2">
        {items?.map(item => (
          <li
            key={item.id}
            data-testid={`wework-arrangement-${item.id}`}
            className="rounded-md border border-border p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="font-medium">{item.definition.name}</p>
                <p className="text-sm text-text-secondary">
                  {t(`wework_automation_${item.bindingStatus}`)}
                  {item.nextRunAt && ` · ${new Date(item.nextRunAt).toLocaleString()}`}
                </p>
              </div>
              <div className="flex gap-2">
                <Button
                  data-testid={`wework-arrangement-toggle-${item.id}`}
                  size="sm"
                  variant="outline"
                  disabled={
                    busy !== null ||
                    (!item.definition.enabled && item.bindingStatus === 'needs_binding')
                  }
                  onClick={() => void toggle(item)}
                >
                  {t(
                    item.definition.enabled ? 'wework_automation_pause' : 'wework_automation_resume'
                  )}
                </Button>
                <Button
                  data-testid={`wework-arrangement-history-${item.id}`}
                  size="sm"
                  variant="ghost"
                  aria-expanded={selected === item.id}
                  onClick={() => {
                    setRuns(null)
                    setSelected(selected === item.id ? null : item.id)
                  }}
                >
                  {t('wework_automation_history')}
                </Button>
              </div>
            </div>
            {selected === item.id && runs && (
              <ul className="mt-3 space-y-1 border-t border-border pt-2 text-sm">
                {runs.length === 0 && <li>{t('wework_automation_no_runs')}</li>}
                {runs.map(run => (
                  <li key={run.id} data-testid={`wework-arrangement-run-${run.id}`}>
                    {new Date(run.scheduledFor).toLocaleString()} ·{' '}
                    {t(`wework_automation_run_${run.status}`)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
