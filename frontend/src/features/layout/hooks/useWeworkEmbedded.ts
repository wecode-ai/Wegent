// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useSyncExternalStore } from 'react'

const subscribe = () => () => {}
const readEmbedded = () => document.documentElement.dataset.weworkEmbedded === 'true'

export function useWeworkEmbedded() {
  return useSyncExternalStore(subscribe, readEmbedded, () => false)
}
