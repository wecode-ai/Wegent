import { useInstalledWorkbenches } from '@/features/harness-apps/useInstalledWorkbenches'
import type { FixedWorkspaceTabPreference } from '@/desktop/appPreferences'
import { INTERACTIONS_PATH } from '@/features/notifications/RuntimeInteractionsContext'
import { useTranslation } from '@/hooks/useTranslation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowDown, ArrowUp, Pin, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { SettingsRow } from '@/components/settings/settings-ui'

interface GeneralFixedWorkspaceTabsProps {
  fixedWorkspaceTabs: FixedWorkspaceTabPreference[]
  startupWorkspaceTabId: string
  disabled: boolean
  onSave: (tabs: FixedWorkspaceTabPreference[], startupWorkspaceTabId?: string) => Promise<void>
}

const BUILT_IN_FIXED_TAB_OPTIONS = ['task', 'board', 'agent'] as const

function useFixedTabWorkbenches(fixedTabs: FixedWorkspaceTabPreference[]) {
  const [open, setOpen] = useState(false)
  const { data, status, reload } = useInstalledWorkbenches(open && isElectronRuntime())
  const options = useMemo(() => {
    const available = new Map<string, FixedWorkspaceTabPreference>()
    if (!data?.length) return available
    const pinned = new Set(
      fixedTabs.filter(tab => tab.kind === 'smart_app').map(tab => tab.installationId)
    )
    for (const app of data) {
      if (pinned.has(app.id)) continue
      available.set(`smart_app:${app.id}`, {
        id: `fixed-smart-app-${app.id}`,
        kind: 'smart_app',
        installationId: app.id,
        title: app.displayName,
      })
    }
    return available
  }, [data, fixedTabs])
  return { options, status, reload, open, setOpen }
}

function moveFixedTab(
  tabs: FixedWorkspaceTabPreference[],
  sourceIndex: number,
  targetIndex: number
): FixedWorkspaceTabPreference[] {
  const next = [...tabs]
  const source = next[sourceIndex]
  next[sourceIndex] = next[targetIndex]
  next[targetIndex] = source
  return next
}

export function GeneralFixedWorkspaceTabs({
  fixedWorkspaceTabs,
  startupWorkspaceTabId,
  disabled,
  onSave,
}: GeneralFixedWorkspaceTabsProps) {
  const { t } = useTranslation('common')
  const workbenches = useFixedTabWorkbenches(fixedWorkspaceTabs)
  const builtInLabel = (kind: (typeof BUILT_IN_FIXED_TAB_OPTIONS)[number], title?: string) =>
    kind === 'agent'
      ? t('workbench.workspace_tab_agent', 'Wegent')
      : (title ?? t(`workbench.general_settings_default_workspace_tab_${kind}`))

  return (
    <SettingsRow
      label={t('workbench.general_settings_fixed_workspace_tabs', '固定标签页')}
      description={t(
        'workbench.general_settings_fixed_workspace_tabs_description',
        '每次启动时按顺序打开；通过加号创建的普通标签页不会在重启后恢复。'
      )}
      className="py-4"
      labelClassName="font-normal"
      children={
        <div className="w-full space-y-2 md:w-[360px]" data-testid="general-fixed-tabs">
          {fixedWorkspaceTabs.map((tab, index) => {
            const label =
              tab.kind === 'smart_app'
                ? (tab.title ?? t('workbench.smart_apps_title', '智能工作台'))
                : tab.kind === 'auxiliary'
                  ? (tab.title ??
                    (tab.contentRoute === INTERACTIONS_PATH
                      ? t('interactions.title', '待你处理')
                      : t('workbench.workspace_tab_auxiliary', '工作区')))
                  : builtInLabel(tab.kind, tab.title)
            return (
              <div
                key={tab.id}
                data-testid={`general-fixed-tab-${tab.id}`}
                className="flex min-h-11 items-center gap-1 rounded-lg border border-border bg-background px-2 md:h-9 md:min-h-0"
              >
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`general-fixed-tab-startup-${tab.id}`}
                  disabled={disabled}
                  aria-pressed={startupWorkspaceTabId === tab.id}
                  aria-label={t(
                    'workbench.general_settings_startup_workspace_tab',
                    '设为启动标签页'
                  )}
                  onClick={() => void onSave(fixedWorkspaceTabs, tab.id)}
                  className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted md:h-6 md:w-6"
                >
                  <Pin
                    className={
                      startupWorkspaceTabId === tab.id ? 'h-3.5 w-3.5 fill-current' : 'h-3.5 w-3.5'
                    }
                  />
                </ControlButton>
                <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`general-fixed-tab-up-${tab.id}`}
                  disabled={disabled || index === 0}
                  onClick={() => {
                    void onSave(moveFixedTab(fixedWorkspaceTabs, index, index - 1))
                  }}
                  className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted disabled:opacity-30 md:h-6 md:w-6"
                  aria-label={t('workbench.move_up', '上移')}
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </ControlButton>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`general-fixed-tab-down-${tab.id}`}
                  disabled={disabled || index === fixedWorkspaceTabs.length - 1}
                  onClick={() => {
                    void onSave(moveFixedTab(fixedWorkspaceTabs, index, index + 1))
                  }}
                  className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted disabled:opacity-30 md:h-6 md:w-6"
                  aria-label={t('workbench.move_down', '下移')}
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </ControlButton>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`general-fixed-tab-remove-${tab.id}`}
                  disabled={disabled || fixedWorkspaceTabs.length === 1}
                  onClick={() => void onSave(fixedWorkspaceTabs.filter(item => item.id !== tab.id))}
                  className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted disabled:opacity-30 md:h-6 md:w-6"
                  aria-label={t('workbench.remove', '移除')}
                >
                  <X className="h-3.5 w-3.5" />
                </ControlButton>
              </div>
            )
          })}
          <SelectRoot
            disabled={disabled}
            value={normalizeSelectValue('')}
            open={workbenches.open}
            onOpenChange={workbenches.setOpen}
            onValueChange={selectedValue => {
              if (!selectedValue) return
              const builtIn = BUILT_IN_FIXED_TAB_OPTIONS.find(kind => kind === selectedValue)
              const nextTab = builtIn
                ? { id: `fixed-${builtIn}`, kind: builtIn }
                : workbenches.options.get(selectedValue)
              if (nextTab) {
                void onSave([...fixedWorkspaceTabs, nextTab])
              }
            }}
          >
            <SelectTrigger
              aria-label={t('workbench.general_settings_add_fixed_workspace_tab')}
              data-testid="general-fixed-tab-add"
              className="w-full"
            />
            <SelectContent>
              <SelectItem value="">
                {t('workbench.general_settings_add_fixed_workspace_tab', '+ 添加固定标签页')}
              </SelectItem>
              {BUILT_IN_FIXED_TAB_OPTIONS.filter(
                kind => !fixedWorkspaceTabs.some(tab => tab.kind === kind)
              ).map(kind => (
                <SelectItem key={kind} value={String(kind)}>
                  {builtInLabel(kind)}
                </SelectItem>
              ))}
              {Array.from(workbenches.options, ([value, tab]) => (
                <SelectItem
                  key={value}
                  value={value}
                  data-testid={`general-fixed-tab-add-${tab.id}`}
                >
                  {tab.title}
                </SelectItem>
              ))}
              {workbenches.status === 'loading' && (
                <SelectItem value="loading" disabled>
                  {t('workbench.smart_apps_loading')}
                </SelectItem>
              )}
            </SelectContent>
          </SelectRoot>
          {workbenches.status === 'error' && (
            <div
              data-testid="general-smart-apps-error"
              role="alert"
              className="text-sm text-destructive"
            >
              <span>{t('workbench.smart_apps_load_failed')}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="general-smart-apps-retry"
                onClick={() =>
                  workbenches.open ? void workbenches.reload() : workbenches.setOpen(true)
                }
                className="ml-2 min-h-11 rounded-md border border-border px-3 text-sm md:min-h-8"
              >
                {t('common.retry')}
              </ControlButton>
            </div>
          )}
        </div>
      }
    />
  )
}
