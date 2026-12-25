import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { HandoffContextMetadata, HandoffSegmentRecord } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowRightLeft, Check, ChevronDown, ChevronRight, Copy, RotateCcw } from 'lucide-react'
import { memo, useCallback, useRef, useState, type ReactNode } from 'react'
import { useElementGeometry } from '@wegent/collaboration/dom-events'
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
                    defaultValue: `省略更早 ${meta.omittedTurns} 轮`,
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
}

// Use the existing summary scroll container, including the panels above this list.
function VirtualHandoffRows({
  segments,
  render,
}: HandoffSegmentsListProps & {
  render: (segment: HandoffSegmentRecord) => ReactNode
}) {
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
    segments.length,
    panel && bounds && stride > 0 ? Math.ceil((panel.bottom - bounds.top) / stride) + overscan : 16
  )
  const rows: ReactNode[] = []
  for (let position = start; position < end; position++) {
    const segment = segments.at(position)
    if (!segment) continue
    rows.push(
      <div
        key={segment.segmentId}
        className="absolute inset-x-0 pb-1 [&>div]:h-full"
        style={{ top: `calc(var(--handoff-row) * ${position})`, height: 'var(--handoff-row)' }}
      >
        {render(segment)}
      </div>
    )
  }
  return (
    <div
      className="relative text-xs [--handoff-row:calc(2lh_+_1rem_+_2px)]"
      style={{ height: `calc(var(--handoff-row) * ${segments.length})` }}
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
      {segments.length > 48 ? (
        <VirtualHandoffRows segments={segments} render={render} />
      ) : (
        <div className="space-y-1">{Array.from(segments.values(), render)}</div>
      )}
    </div>
  )
})
