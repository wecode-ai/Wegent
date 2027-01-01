// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Terminal } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import PublicConfigList from './PublicConfigList'

export default function PublicShellList() {
  return (
    <PublicConfigList
      resource="shell"
      icon={Terminal}
      list={adminApis.getPublicShells}
      create={adminApis.createPublicShell}
      update={adminApis.updatePublicShell}
      remove={adminApis.deletePublicShell}
      summary={item => item.shell_type && <span>Type: {item.shell_type}</span>}
    />
  )
}
