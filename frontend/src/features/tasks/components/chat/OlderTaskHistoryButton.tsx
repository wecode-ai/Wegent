// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { TaskHistoryCursor } from '@wegent/chat-core'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

interface OlderTaskHistoryButtonProps {
  before?: TaskHistoryCursor | null
  containerRef: RefObject<HTMLDivElement | null>
  load: (before: TaskHistoryCursor, onBeforeMerge: () => void) => Promise<void>
}

export function OlderTaskHistoryButton({
  before,
  containerRef,
  load,
}: OlderTaskHistoryButtonProps) {
  const { t } = useTranslation('chat')
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const requestPending = useRef(false)
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null)

  useLayoutEffect(() => {
    const previous = anchor.current
    const container = containerRef.current
    anchor.current = null
    if (previous?.element.isConnected && container?.contains(previous.element)) {
      container.scrollTop += previous.element.getBoundingClientRect().top - previous.top
    }
  }, [before, containerRef])

  const loadOlder = async () => {
    if (!before || requestPending.current) return
    requestPending.current = true
    setLoading(true)
    setFailed(false)
    try {
      await load(before, () => {
        const element = containerRef.current?.querySelector<HTMLElement>('[data-message-type]')
        if (element) anchor.current = { element, top: element.getBoundingClientRect().top }
      })
    } catch {
      setFailed(true)
    } finally {
      requestPending.current = false
      setLoading(false)
    }
  }

  if (!before) return null

  return (
    <div className="mb-6 flex flex-col items-center gap-1">
      <Button
        variant="outline"
        className="min-h-11"
        data-testid="load-older-task-messages"
        aria-busy={loading}
        disabled={loading}
        onClick={loadOlder}
      >
        {t(loading ? 'history_loading' : 'history_load_older')}
      </Button>
      {failed && (
        <p role="alert" className="text-sm text-text-muted">
          {t('history_load_error')}
        </p>
      )}
    </div>
  )
}
