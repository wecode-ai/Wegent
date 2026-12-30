// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import client from './client'
import type {
  DingtalkDocTreeResponse,
  DingtalkNodeSource,
  DingtalkSyncStatus,
  DingtalkSyncResult,
} from '@/types/dingtalk-doc'

function createDirectoryApi(path: string) {
  return {
    getTree: () => client.get<DingtalkDocTreeResponse>(path),
    getSyncStatus: () => client.get<DingtalkSyncStatus>(`${path}/sync-status`),
    sync: () => client.post<DingtalkSyncResult>(`${path}/sync`),
  }
}

export const dingtalkDocApi = {
  docs: createDirectoryApi('/dingtalk-docs'),
  wikispace: createDirectoryApi('/dingtalk-wikispace'),
} satisfies Record<DingtalkNodeSource, ReturnType<typeof createDirectoryApi>>
