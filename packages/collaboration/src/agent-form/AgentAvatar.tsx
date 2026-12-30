// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { pluginNameInitial } from '@wegent/chat-core/plugin-reference'
import styles from '../platform/AgentMarket.module.css'

export function AgentAvatar({ name, ownerType }: { name: string; ownerType?: string }) {
  return (
    <span className={styles.avatar} data-owner={ownerType} aria-hidden="true">
      {pluginNameInitial(name)}
    </span>
  )
}
