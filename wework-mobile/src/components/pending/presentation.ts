import type { PendingEntry } from '@/domain/pendingWork'
import { directApprovalKind } from '@/domain/requestUserInput'
import { confirmNativeAction } from '@/services/errorAlerts'

export { formatNotificationTime } from '../../../../wework/src/features/notifications/notificationTime'

export const sources = {
  task: { label: '任务', icon: 'chatbubbles-outline', dark: '#6eb4ff', light: '#1466d4' },
  project: { label: '项目', icon: 'folder-outline', dark: '#ffbb77', light: '#a65700' },
  stand_in: { label: '助理', icon: 'sparkles-outline', dark: '#b3a1ff', light: '#7245c9' },
} as const

export function confirmDismiss(onConfirm: () => void, count?: number) {
  confirmNativeAction(
    count ? '忽略全部 ' + count + ' 条待办？' : '暂不处理这条待办？',
    '仅在本机收起提醒，不会发送回复、批准操作或更改项目事项状态。可在「已处理」中查看。',
    { confirmLabel: count ? '全部忽略' : '收起提醒', destructive: !!count, onConfirm }
  )
}

export function isApproval(row: PendingEntry) {
  const payload = row.block?.renderPayload
  return !!(
    payload &&
    (directApprovalKind(payload) || payload.approvalKind || payload.approval_kind)
  )
}

export function historyStatus(row: PendingEntry) {
  if (row.retainedDraft) return '草稿已保留'
  return row.dismissed ? '已忽略' : row.closure ? '已自动收起' : '已处理'
}

export function waitingTime(row: PendingEntry) {
  if (!row.waitingSince || row.answeredAt != null) return ''
  const start = Date.parse(row.waitingSince)
  if (!Number.isFinite(start)) return ''
  const minutes = Math.max(0, Math.floor((Date.now() - start) / 60_000))
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const duration = days
    ? days + '天' + (hours % 24) + '小时'
    : hours
      ? hours + '小时' + (minutes % 60) + '分钟'
      : minutes + '分钟'
  return '在你这里 ' + duration
}
