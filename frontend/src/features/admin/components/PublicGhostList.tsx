// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Ghost } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import PublicConfigList from './PublicConfigList'

export default function PublicGhostList() {
  return (
    <PublicConfigList
      resource="ghost"
      icon={Ghost}
      list={adminApis.getPublicGhosts}
      create={adminApis.createPublicGhost}
      update={adminApis.updatePublicGhost}
      remove={adminApis.deletePublicGhost}
      summary={item =>
        item.description && <span className="truncate max-w-[200px]">{item.description}</span>
      }
    />
  )
}
