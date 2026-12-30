// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useState } from 'react'

interface Resource<T> {
  data?: T
  failure?: unknown
  generation: number
  status: 'ready' | 'loading' | 'failed'
}

// Each owner is keyed by account and resource. Only a same-scope reload keeps the old data.
export function useConnectorResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  isCurrent: () => boolean
) {
  const [resource, setResource] = useState<Resource<T>>({ status: 'loading', generation: 0 })
  const [request, setRequest] = useState(0)
  const reload = useCallback(() => {
    setResource(previous => ({ ...previous, status: 'loading' }))
    setRequest(previous => previous + 1)
  }, [])

  const update = (replace: (data: T) => T) => {
    setResource(previous =>
      previous.data === undefined ? previous : { ...previous, data: replace(previous.data) }
    )
  }

  useEffect(() => {
    if (!isCurrent()) return
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && isCurrent()
    void load(controller.signal).then(
      data => {
        if (current()) setResource({ data, status: 'ready', generation: request })
      },
      failure => {
        if (current()) setResource(previous => ({ ...previous, status: 'failed', failure }))
      }
    )
    return () => controller.abort()
  }, [isCurrent, load, request])

  return { ...resource, reload, update }
}
