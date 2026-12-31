import { memo, type ReactNode } from 'react'
import type { ChangeRequestVisualStatus } from '@/features/workbench/changeRequestStatus'
import { changeRequestStatusTone } from '@/components/common/changeRequestStatusTone'
import { cn } from '@/lib/utils'

// The small source dot gives the terminal and its status room at 16 px.
const stem = 'M2.85 3v7.88'
const nodes = (
  <>
    <circle cx="2.85" cy="2.95" r="1.64" fill="currentColor" stroke="none" />
    <circle cx="2.85" cy="12.6" r="1.72" />
  </>
)
const fork = 'M2.85 10.6C4.52 6.19 12.25 9.34 12.25 5.1'
const tip = <circle cx="12.25" cy="3.15" r="1.95" />
const openBranch = (
  <>
    {nodes}
    <path d={stem + fork} />
    {tip}
  </>
)
const draftBranch = (
  <>
    {nodes}
    <path d={stem} />
    <path d={fork} pathLength="12" strokeDasharray="1.55 2.95" strokeDashoffset="-0.7" />
    {tip}
  </>
)
const mergedBranch = (
  <>
    {nodes}
    <path d={stem + 'M2.85 5.02C4.68 9.42 12.25 5.95 12.25 12.32'} />
    <circle cx="12.25" cy="12.32" r="2.42" fill="currentColor" stroke="none" />
  </>
)
const shortBranch = stem + 'M2.85 10.6C3.67 8.45 5.74 8.78 7.21 8.23'
const closedBranch = (
  <>
    {nodes}
    <path d={shortBranch + 'M7.05 1.9l7.32 7.32'} />
  </>
)
const passedBranch = (
  <>
    {nodes}
    <path d={stem + 'M2.85 10.6C4.2 7.03 8.2 9.16 10.12 6.95L14.5 1.9M7.44 4.46l2.68 2.49'} />
  </>
)

const markStroke = (width: number) => `calc(${width}px + var(--git-emphasis, 0px) * 0.8)`

function branchWithMark(mark: ReactNode) {
  return (
    <>
      {nodes}
      <path d={shortBranch} />
      {mark}
    </>
  )
}

const pendingGlyph = branchWithMark(
  <>
    <circle cx="10.35" cy="3.4" r="2.35" />
    <path d="M11.89 5.18l2.94 3.42" strokeWidth={markStroke(1.78)} />
  </>
)
const clockGlyph = branchWithMark(
  <>
    <circle cx="11.4" cy="4.1" r="3.05" />
    <path d="M11.4 2.6v1.55h1.35" strokeWidth={markStroke(1.25)} />
  </>
)
const checkingGlyph = branchWithMark(
  <g style={{ transformOrigin: '11.4px 4.1px' }} className="motion-safe:animate-spin">
    <path d="M11.4 1.45a2.65 2.65 0 1 1-2.65 2.65" strokeWidth={markStroke(1.65)} />
  </g>
)
const failedGlyph = branchWithMark(
  <path d="M9.47 1.94l4.84 4.84m0-4.84L9.47 6.78" strokeWidth={markStroke(1.72)} />
)
const conflictGlyph = branchWithMark(
  <path d="M11.64 1.64v3.15m0 3.18h.01" strokeWidth={markStroke(1.92)} />
)

// Preserve distinct visual states for merge queue statuses (queued clock, checking spinner, timed-out clock).
const statusGlyphs: Record<ChangeRequestVisualStatus, ReactNode> = {
  draft: draftBranch,
  open: openBranch,
  checks_pending: pendingGlyph,
  checks_passed: passedBranch,
  checks_failed: failedGlyph,
  merge_conflict: conflictGlyph,
  merge_queue_queued: clockGlyph,
  merge_queue_checking: checkingGlyph,
  merge_queue_failed: failedGlyph,
  merge_queue_timed_out: clockGlyph,
  merge_queue_conflicting: conflictGlyph,
  merge_queue_removed: openBranch,
  closed: closedBranch,
  merged: mergedBranch,
}

export const ChangeRequestStatusGlyph = memo(function ChangeRequestStatusGlyph({
  status,
  size = 'compact',
  className,
  mainIconTestId,
}: {
  status: ChangeRequestVisualStatus
  size?: 'compact' | 'environment'
  className?: string
  mainIconTestId?: string
}) {
  const tone = changeRequestStatusTone(status)
  const glyph = statusGlyphs[status]

  return (
    <svg
      data-testid={mainIconTestId}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="calc(1.5px + var(--git-emphasis, 0px))"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(
        'inline-block shrink-0 overflow-visible group-hover/request:[--git-emphasis:0.225px] group-active/request:[--git-emphasis:0.375px]',
        size === 'environment' ? 'size-[18px]' : 'size-[clamp(1rem,1.125em,1.25rem)]',
        tone,
        className
      )}
      aria-hidden="true"
    >
      {glyph}
    </svg>
  )
})
