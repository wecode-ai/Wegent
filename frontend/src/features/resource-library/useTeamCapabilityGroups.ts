// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import { listGroups } from '@/apis/groups'
import type { Group } from '@/types/group'

export interface TeamGroupSelection {
  all: boolean
  groupNames: string[]
}

export type TeamGroupStatus = 'loading' | 'ready' | 'error'

interface UseTeamCapabilityGroupsOptions {
  enabled?: boolean
  initialGroupName?: string
  accountId?: number
}

export function useTeamCapabilityGroups({
  enabled = true,
  initialGroupName,
  accountId,
}: UseTeamCapabilityGroupsOptions = {}) {
  const [directory, setDirectory] = useState<{
    accountId?: number
    groups: Group[]
    status: TeamGroupStatus
  }>({ accountId, groups: [], status: 'loading' })
  const [selection, setSelection] = useState<TeamGroupSelection>(() =>
    initialGroupName
      ? { all: false, groupNames: [initialGroupName] }
      : { all: true, groupNames: [] }
  )
  const loadStateRef = useRef<{ accountId?: number; controller: AbortController } | null>(null)

  const reload = useCallback(async () => {
    loadStateRef.current?.controller.abort()
    const request = { accountId, controller: new AbortController() }
    loadStateRef.current = request
    setDirectory(current => ({
      accountId,
      groups: current.accountId === accountId ? current.groups : [],
      status: 'loading',
    }))
    try {
      const response = await listGroups({ page: 1, limit: 100 }, request.controller.signal)
      if (loadStateRef.current !== request) return
      setDirectory({ accountId, groups: response.items, status: 'ready' })
      setSelection(current => {
        if (current.all) return current

        const availableNames = new Set(response.items.map(group => group.name))
        const availableSelection = current.groupNames.filter(groupName =>
          availableNames.has(groupName)
        )

        return availableSelection.length > 0
          ? { all: false, groupNames: availableSelection }
          : { all: true, groupNames: [] }
      })
    } catch {
      if (loadStateRef.current !== request) return
      loadStateRef.current = null
      setDirectory({ accountId, groups: [], status: 'error' })
    }
  }, [accountId])

  useEffect(() => {
    if (loadStateRef.current?.accountId !== accountId) {
      loadStateRef.current?.controller.abort()
      loadStateRef.current = null
    }
    if (enabled && !loadStateRef.current) {
      void reload()
    }
  }, [accountId, enabled, reload])

  useEffect(
    () => () => {
      loadStateRef.current?.controller.abort()
      loadStateRef.current = null
    },
    []
  )

  useEffect(() => {
    if (initialGroupName) {
      setSelection({ all: false, groupNames: [initialGroupName] })
    }
  }, [initialGroupName])

  const currentDirectory = directory.accountId === accountId ? directory : null
  const status: TeamGroupStatus = currentDirectory?.status ?? 'loading'
  return {
    groups: currentDirectory?.groups ?? [],
    selection,
    setSelection,
    status,
    reload,
  }
}
