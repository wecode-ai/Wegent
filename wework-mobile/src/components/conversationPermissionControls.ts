import {
  DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  type RuntimeCommandApprovalMode,
  type RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'
import type { Choice } from './ChoiceSheet'

export const COMMAND_APPROVAL_OPTIONS = [
  {
    id: 'manual',
    label: '人工确认高危命令',
    description: '每次由你决定是否执行',
    icon: 'hand-left-outline' as const,
  },
  {
    id: 'ai',
    label: 'AI 审核高危命令',
    description: '由模型审核并决定是否执行',
    icon: 'sparkles-outline' as const,
  },
  {
    id: 'automatic',
    label: '自动执行高危命令',
    description: '无需逐次确认',
    icon: 'flash-outline' as const,
  },
] as const

export function commandApprovalLabel(mode: RuntimeCommandApprovalMode): string {
  return COMMAND_APPROVAL_OPTIONS.find(option => option.id === mode)?.label ?? 'AI 审核高危命令'
}

export function permissionChoices(
  selected: RuntimePermissionMode,
  onSelect: (value: RuntimePermissionMode) => void,
  phoneLocal = false,
  onRequestFullAccessConfirm?: () => void,
  commandApproval: RuntimeCommandApprovalMode = DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  onSelectCommandApproval?: (mode: RuntimeCommandApprovalMode) => void,
  onRequestAutomaticConfirm?: () => void,
  approvals: readonly (typeof COMMAND_APPROVAL_OPTIONS)[number][] = []
): Choice[] {
  const showCommandApproval =
    approvals.length > 0 &&
    !phoneLocal &&
    selected === 'full-access' &&
    Boolean(onSelectCommandApproval)
  return [
    {
      id: 'read-only',
      sectionTitle: '访问范围',
      icon: 'eye-outline',
      label: '只读',
      disabled: phoneLocal,
      detail: phoneLocal ? '本机执行环境不支持' : '仅可读取文件，无法修改文件或运行命令',
      selected: selected === 'read-only',
      onPress: () => onSelect('read-only'),
    },
    {
      id: 'workspace-write',
      icon: 'folder-outline',
      label: '工作区',
      disabled: phoneLocal,
      detail: phoneLocal ? '本机执行环境不支持' : '仅可在当前工作区内读写文件并运行命令',
      selected: selected === 'workspace-write',
      onPress: () => onSelect('workspace-write'),
    },
    {
      id: 'full-access',
      icon: 'warning-outline',
      tone: 'danger',
      label: '完整访问',
      detail: phoneLocal ? '限 App 沙盒内的文件和运行环境' : '可在工作区外读写文件并执行命令',
      separatorAfter: showCommandApproval,
      selected: selected === 'full-access',
      onPress: () => {
        if (phoneLocal || selected === 'full-access') {
          onSelect('full-access')
        }
      },
      onAfterDismiss:
        phoneLocal || selected === 'full-access' ? undefined : onRequestFullAccessConfirm,
    },
    ...(showCommandApproval
      ? approvals.map((option, index) => ({
          id: `command-approval-${option.id}`,
          sectionTitle: index === 0 ? '高危命令审批' : undefined,
          icon: option.icon,
          tone: option.id === 'automatic' ? ('danger' as const) : ('default' as const),
          label: option.label,
          detail: option.description,
          selected: commandApproval === option.id,
          onPress: () => {
            if (option.id === 'automatic' && commandApproval !== 'automatic') return
            onSelectCommandApproval?.(option.id)
          },
          onAfterDismiss:
            option.id === 'automatic' && commandApproval !== 'automatic'
              ? onRequestAutomaticConfirm
              : undefined,
        }))
      : []),
  ]
}

export function permissionModeLabel(mode: RuntimePermissionMode): string {
  if (mode === 'read-only') return '只读'
  if (mode === 'workspace-write') return '工作区'
  return '完整访问'
}

export function permissionModeIcon(mode: RuntimePermissionMode) {
  if (mode === 'read-only') return 'eye-outline' as const
  if (mode === 'workspace-write') return 'folder-outline' as const
  return 'warning-outline' as const
}
