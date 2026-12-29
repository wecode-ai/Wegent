// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef, useState } from 'react'
import { dingtalkDocApi } from '@/apis/dingtalk-doc'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  DingtalkDocTreeResponse,
  DingtalkNodeSource,
  DingtalkSyncStatus,
  DingtalkSyncResult,
} from '@/types/dingtalk-doc'
import { createLatestRequestGuard } from '@/utils/latest-request-guard'

type Directory = {
  tree: DingtalkDocTreeResponse
  status: DingtalkSyncStatus
}

type Phase = 'loading' | 'syncing' | 'ready' | 'loadFailed' | 'syncFailed'

export function useDingTalkTree(source: DingtalkNodeSource, enabled: boolean) {
  const { t } = useTranslation('chat')
  const api = dingtalkDocApi[source]
  const [requests] = useState(createLatestRequestGuard)
  // Leaving the picker invalidates reads, but a provider sync is still in progress.
  const pending = useRef<Partial<Record<DingtalkNodeSource, Promise<DingtalkSyncResult>>>>({})
  const [directory, setDirectory] = useState<Directory>()
  const [phase, setPhase] = useState<Phase>('loading')

  const refresh = useCallback(async () => {
    const id = requests.begin()
    const sync = pending.current[source]
    if (sync) {
      setPhase('syncing')
      try {
        await sync
      } catch {
        if (requests.isLatest(id)) setPhase('syncFailed')
        return
      }
      if (!requests.isLatest(id)) return
    }

    setPhase('loading')
    try {
      const [tree, status] = await Promise.all([api.getTree(), api.getSyncStatus()])
      if (!requests.isLatest(id)) return
      setDirectory({ tree, status })
      setPhase('ready')
    } catch {
      if (requests.isLatest(id)) setPhase('loadFailed')
    }
  }, [api, requests, source])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    return requests.invalidate
  }, [enabled, refresh, requests])

  return {
    nodes: directory?.tree.nodes ?? [],
    totalCount: directory?.tree.total_count ?? 0,
    configured: directory?.status.is_configured ?? false,
    lastSyncedAt: directory?.status.last_synced_at,
    loading: phase === 'loading',
    syncing: phase === 'syncing',
    error: phase === 'loadFailed' || phase === 'syncFailed' ? t(`dingtalkDocs.${phase}`) : null,
    onRetry: refresh,
    onSync: () => {
      pending.current[source] ??= api.sync().finally(() => {
        delete pending.current[source]
      })
      return refresh()
    },
  }
}
