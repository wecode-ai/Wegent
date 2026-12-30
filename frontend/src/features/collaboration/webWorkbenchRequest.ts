// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { WorkbenchRequest } from '@wegent/collaboration/project-workbench'
import { apiClient } from '@/apis/client'

/** Bind both project and publisher calls to the current account and backend. */
export function webWorkbenchRequest(accountScope: string): WorkbenchRequest {
  return async (path, init) => {
    if (String(apiClient.getCacheScope()) !== accountScope || !path.startsWith('/api/v1/')) {
      throw new Error('Invalid workbench request scope')
    }
    return apiClient.requestJson(path.slice('/api'.length), { ...init, cache: 'no-store' })
  }
}
