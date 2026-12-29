import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { HandoffContextMetadata, HandoffSegmentRecord } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowRightLeft, Check, ChevronDown, ChevronRight, Copy, RotateCcw } from 'lucide-react'
import { memo, useCallback, useRef, useState, type ReactNode } from 'react'
import { useElementGeometry, useIntersectionEvent } from '@wegent/collaboration/dom-events'
import type { RuntimeHandoffIndex } from '@/features/workbench/runtimeHandoffIndex'

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

function readHandoffMeta(meta: HandoffSegmentRecord['handoffMeta']): HandoffContextMetadata | null {
  if (!meta || typeof meta !== 'object') return null
  const record = meta as Record<string, unknown>
  if (typeof record.estimatedTokens !== 'number' || typeof record.tokenCap !== 'number') {
    return null
  }
  return {
    reason: typeof record.reason === 'string' ? record.reason : 'provider_switch',
    fromRuntime: typeof record.fromRuntime === 'string' ? record.fromRuntime : '',
    fromModelLabel: typeof record.fromModelLabel === 'string' ? record.fromModelLabel : '',
    estimatedTokens: record.estimatedTokens,
    tokenCap: record.tokenCap,
    omittedTurns: typeof record.omittedTurns === 'number' ? record.omittedTurns : 0,
    includedTurns: typeof record.includedTurns === 'number' ? record.includedTurns : 0,
    includedWorkspaceDiff: Boolean(record.includedWorkspaceDiff),
  }
}

export interface PendingHandoffBannerProps {
  targetLabel: string
  onRestoreOriginal: () => void
  className?: string
}

export function PendingHandoffBanner({
  targetLabel,
  onRestoreOriginal,
  className,
}: PendingHandoffBannerProps) {
  const { t } = useTranslation('common')
  return (
    <div
      data-testid="pending-handoff-banner"
      className={cn(
        'mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/40 px-3 py-1.5 text-xs text-text-secondary',
        className
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        <span className="truncate">
          {t('workbench.handoff_pending_hint', {
            target: targetLabel,
            defaultValue: `下一条消息将接力至 ${targetLabel}`,
          })}
        </span>
      </span>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="pending-handoff-restore-button"
        onClick={onRestoreOriginal}
        className="flex h-6 shrink-0 items-center gap-1 rounded px-2 text-xs text-text-secondary hover:bg-hover hover:text-text-primary"
      >
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
        <span>{t('workbench.handoff_restore_tool', '恢复原工具')}</span>
      </ControlButton>
    </div>
  )
}

export interface HandoffRecoveryBannerProps {
  segment: HandoffSegmentRecord
  busy?: boolean
  retrying?: boolean
  onRetry: () => void
  className?: string
}

export function HandoffRecoveryBanner({
  segment,
  busy = false,
  retrying = false,
  onRetry,
  className,
}: HandoffRecoveryBannerProps) {
  const { t } = useTranslation('common')
  return (
    <div
      data-testid="handoff-recovery-banner"
      className={cn(
        'mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-text-primary',
        className
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
        <span className="truncate">
          {t('workbench.handoff_recovery_hint', {
            target: segment.modelLabel,
            defaultValue: `接力至 ${segment.modelLabel} 尚未成功启动，请重试接力继续对话`,
          })}
        </span>
      </span>
      <ControlButton
        variant="unstyled"
        type="button"
        disabled={busy || retrying}
        data-testid="handoff-recovery-retry-button"
        onClick={onRetry}
        className="flex h-6 shrink-0 items-center gap-1 rounded bg-amber-500/20 px-2.5 text-xs font-medium text-text-primary hover:bg-amber-500/30 disabled:opacity-50"
      >
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
        <span>
          {retrying
            ? t('workbench.handoff_retrying', '正在重试…')
            : t('workbench.handoff_retry_button', '重试接力')}
        </span>
      </ControlButton>
    </div>
  )
}

export interface HandoffSegmentDividerProps {
  segment: HandoffSegmentRecord
  previousSessionId?: string | null
  className?: string
}

export const HandoffSegmentDivider = memo(function HandoffSegmentDivider({
  segment,
  previousSessionId,
  className,
}: HandoffSegmentDividerProps) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const meta = readHandoffMeta(segment.handoffMeta)

  const copySessionId = (id: string) => {
    void navigator.clipboard
      ?.writeText(id)
      .then(() => {
        setCopiedId(id)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopiedId(current => (current === id ? null : current))
        }, 1500)
      })
      .catch(() => {})
  }

  const clearCopyTimerOnUnmount = useCallback((node: HTMLDivElement | null) => {
    if (!node && copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  return (
    <div
      ref={clearCopyTimerOnUnmount}
      data-testid="handoff-segment-divider"
      data-segment-id={segment.segmentId}
      className={cn('my-3 select-none', className)}
    >
      <div className="flex items-center gap-2">
        <div className="h-px flex-1 bg-border/50" />
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="handoff-segment-divider-toggle"
          onClick={() => setExpanded(open => !open)}
          className="flex h-6 items-center gap-1 rounded-full px-2.5 text-xs text-text-muted hover:bg-hover hover:text-text-secondary"
        >
          <span>
            {t('workbench.handoff_divider_label', {
              target: segment.modelLabel,
              defaultValue: `已接力至 ${segment.modelLabel}`,
            })}
          </span>
          {expanded ? (
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3 w-3" aria-hidden="true" />
          )}
        </ControlButton>
        <div className="h-px flex-1 bg-border/50" />
      </div>
      {expanded && (
        <div
          data-testid="handoff-segment-divider-details"
          className="mx-auto mt-1.5 max-w-md rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs text-text-secondary"
        >
          {meta && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                {t('workbench.handoff_context_budget', {
                  used: formatTokenCount(meta.estimatedTokens),
                  cap: formatTokenCount(meta.tokenCap),
                  defaultValue: `上下文 ${formatTokenCount(meta.estimatedTokens)} / ${formatTokenCount(meta.tokenCap)} tokens`,
                })}
              </span>
              {meta.omittedTurns > 0 && (
                <span>
                  {t('workbench.handoff_omitted_turns', {
                    count: meta.omittedTurns,
                    defaultValue: `已省略 ${meta.omittedTurns} 条较早的消息`,
                  })}
                </span>
              )}
            </div>
          )}
          <div className="mt-1.5 space-y-1">
            {previousSessionId && (
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-text-muted">
                  {t('workbench.handoff_previous_session', '上一段会话 ID')}:{' '}
                  <code className="font-mono text-text-secondary">{previousSessionId}</code>
                </span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="handoff-copy-previous-session"
                  onClick={() => copySessionId(previousSessionId)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-hover"
                  aria-label={t('common.copy', '复制')}
                >
                  {copiedId === previousSessionId ? (
                    <Check className="h-3.5 w-3.5 text-success" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </ControlButton>
              </div>
            )}
            {segment.nativeSessionId && (
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-text-muted">
                  {t('workbench.handoff_current_session', '当前段会话 ID')}:{' '}
                  <code className="font-mono text-text-secondary">{segment.nativeSessionId}</code>
                </span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="handoff-copy-current-session"
                  onClick={() => copySessionId(segment.nativeSessionId!)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-hover"
                  aria-label={t('common.copy', '复制')}
                >
                  {copiedId === segment.nativeSessionId ? (
                    <Check className="h-3.5 w-3.5 text-success" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </ControlButton>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})

export interface HandoffSegmentsListProps {
  segments: RuntimeHandoffIndex
  load?: (sequences: readonly number[]) => Promise<boolean>
}

type HandoffRowsProps = HandoffSegmentsListProps & {
  total: number
  render: (segment: HandoffSegmentRecord) => ReactNode
}

const PAGE_SIZE = 16

// Segment numbers are contiguous on disk, even when the transcript cache has gaps.
// Observe one page, not each row, so scrolling never fetches the intervening history.
function HandoffRows({
  segments,
  load,
  render,
  total,
  start = 0,
}: HandoffRowsProps & { start?: number }) {
  const { t } = useTranslation('common')
  const page = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle')
  const virtual = total > 48
  const end = virtual ? Math.min(start + PAGE_SIZE, total) : total
  const request = useCallback(async () => {
    if (!load || state === 'loading') return
    const missing: number[] = []
    for (let seq = start; seq < end; seq++) {
      if (!segments.currentBySequence(seq)) missing.push(seq)
    }
    if (missing.length) {
      setState('loading')
      setState((await load(missing)) ? 'idle' : 'failed')
    }
  }, [load, start, end, segments, state])
  const observe = useCallback<IntersectionObserverCallback>(
    (entries, observer) => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void request()
    },
    [request]
  )

  const rows: ReactNode[] = []
  let shownStatus = false
  for (let seq = start; seq < end; seq++) {
    const segment = load ? segments.currentBySequence(seq) : segments.at(seq)
    let row = segment ? render(segment) : null
    if (!segment && !shownStatus) {
      shownStatus = true
      row =
        state === 'failed' ? (
          <ControlButton
            type="button"
            variant="unstyled"
            data-testid={`handoff-page-retry-${start}`}
            onClick={() => void request()}
          >
            {t('workbench.handoff_segments_retry')}
          </ControlButton>
        ) : (
          <span className="text-text-muted">{t('common.loading')}</span>
        )
    }
    rows.push(
      <div key={seq} className={virtual ? 'h-[var(--handoff-row)] pb-1 [&>div]:h-full' : undefined}>
        {row}
      </div>
    )
  }
  useIntersectionEvent(page, observe, { enabled: !!load && shownStatus && state === 'idle' })
  return (
    <div
      ref={page}
      className={virtual ? 'absolute inset-x-0' : 'space-y-1'}
      style={virtual ? { top: `calc(var(--handoff-row) * ${start})` } : undefined}
    >
      {rows}
    </div>
  )
}

// Use the existing summary scroll container, including the panels above this list.
function VirtualHandoffRows(props: HandoffRowsProps) {
  const { total } = props
  const host = useRef<HTMLElement | null>(null)
  const firstRowBounds = useRef<HTMLDivElement | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => {
    firstRowBounds.current = node
    host.current = node?.closest<HTMLElement>('[data-environment-info-popover]') ?? null
  }, [])
  const geometry = useElementGeometry([host, firstRowBounds])?.elements
  const panel = geometry?.[0]
  const bounds = geometry?.[1]
  // Reserve two text lines even while a native session ID is pending. Measure
  // the actual stride so zoom and text-size changes preserve scroll positions.
  const stride = bounds?.height ?? 0
  const overscan = 5
  const start =
    panel && bounds && stride > 0
      ? Math.max(0, Math.floor((panel.top - bounds.top) / stride) - overscan)
      : 0
  const end = Math.min(
    total,
    panel && bounds && stride > 0
      ? Math.ceil((panel.bottom - bounds.top) / stride) + overscan
      : PAGE_SIZE
  )
  const rows: ReactNode[] = []
  for (let seq = start - (start % PAGE_SIZE); seq < end; seq += PAGE_SIZE) {
    rows.push(<HandoffRows key={seq} {...props} start={seq} />)
  }
  return (
    <div
      className="relative text-xs [--handoff-row:calc(2lh_+_1rem_+_2px)]"
      style={{ height: `calc(var(--handoff-row) * ${total})` }}
    >
      <div
        ref={attach}
        aria-hidden="true"
        className="pointer-events-none absolute top-0 h-[var(--handoff-row)]"
      />
      {rows}
    </div>
  )
}

export const HandoffSegmentsList = memo(function HandoffSegmentsList({
  segments,
  load,
}: HandoffSegmentsListProps) {
  const { t } = useTranslation('common')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const clearCopyTimerOnUnmount = useCallback((node: HTMLDivElement | null) => {
    if (!node && copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])
  if (segments.length === 0) return null
  const total = load && segments.active ? segments.active.segmentSeq + 1 : segments.length

  const copySessionId = (id: string) => {
    void navigator.clipboard
      ?.writeText(id)
      .then(() => {
        setCopiedId(id)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopiedId(current => (current === id ? null : current))
        }, 1500)
      })
      .catch(() => {})
  }

  const render = (segment: HandoffSegmentRecord) => (
    <div
      key={segment.segmentId}
      className="flex items-center justify-between gap-2 rounded-md border border-border/40 bg-muted/20 px-2.5 py-1.5 text-xs"
    >
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-text-primary">{segment.modelLabel}</div>
        {segment.nativeSessionId && (
          <div className="truncate font-mono text-text-muted">{segment.nativeSessionId}</div>
        )}
      </div>
      {segment.nativeSessionId && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`handoff-segment-copy-${segment.segmentSeq}`}
          onClick={() => copySessionId(segment.nativeSessionId!)}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-hover hover:text-text-primary"
          aria-label={t('common.copy', '复制')}
        >
          {copiedId === segment.nativeSessionId ? (
            <Check className="h-3.5 w-3.5 text-success" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </ControlButton>
      )}
    </div>
  )

  return (
    <div ref={clearCopyTimerOnUnmount} data-testid="handoff-segments-list" className="space-y-1.5">
      <div className="text-xs font-medium text-text-secondary">
        {t('workbench.handoff_segments_title', '接力会话段')}
      </div>
      {total > 48 ? (
        <VirtualHandoffRows segments={segments} total={total} load={load} render={render} />
      ) : (
        <HandoffRows segments={segments} total={total} load={load} render={render} />
      )}
    </div>
  )
})
