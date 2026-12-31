import type { ChangeRequestVisualStatus } from '@/features/workbench/changeRequestStatus'
import { cn } from '@/lib/utils'

// Mix the theme colors toward the contrasting pole for thin strokes.
const openTone =
  'text-[color:color-mix(in_srgb,rgb(var(--color-success))_80%,light-dark(black,white))] wework:text-[color:light-dark(#158054,#54d398)]'
const errorTone =
  'text-[color:color-mix(in_srgb,rgb(var(--color-destructive))_70%,light-dark(black,white))] wework:text-[color:light-dark(#c5243b,#ff8187)]'
const pendingTone =
  'text-[color:color-mix(in_srgb,rgb(var(--color-warning))_70%,light-dark(black,white))] wework:text-[color:light-dark(#a35405,#efb147)]'
const draftTone = 'wework:text-[color:light-dark(#636773,#a2a8b4)]'
const mutedTone =
  'text-[color:color-mix(in_srgb,rgb(var(--color-text-secondary))_80%,light-dark(black,white))]'
const mergedTone = 'text-[color:light-dark(#7849cc,#b296ff)]'

const statusTones: Record<ChangeRequestVisualStatus, string> = {
  draft: cn(mutedTone, draftTone),
  open: openTone,
  checks_pending: pendingTone,
  checks_passed: openTone,
  checks_failed: errorTone,
  merge_conflict: errorTone,
  merge_queue_queued: pendingTone,
  merge_queue_checking: pendingTone,
  merge_queue_failed: errorTone,
  merge_queue_timed_out: errorTone,
  merge_queue_conflicting: errorTone,
  merge_queue_removed: mutedTone,
  closed: mutedTone,
  merged: mergedTone,
}

export function changeRequestStatusTone(status: ChangeRequestVisualStatus): string {
  return statusTones[status]
}
