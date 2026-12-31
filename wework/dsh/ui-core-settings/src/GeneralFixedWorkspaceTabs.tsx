import { useInstalledWorkbenches } from '@/features/harness-apps/useInstalledWorkbenches'
import { defaultAppPreferences, type FixedWorkspaceTabPreference } from '@/desktop/appPreferences'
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
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { SettingsRow } from '@/components/settings/settings-ui'

interface GeneralFixedWorkspaceTabsProps {
  fixedWorkspaceTabs: FixedWorkspaceTabPreference[]
  startupWorkspaceTabId: string
  disabled: boolean
  onSave: (tabs: FixedWorkspaceTabPreference[], startupWorkspaceTabId?: string) => Promise<void>
}

const builtIns = defaultAppPreferences.fixedWorkspaceTabs
const builtInIds = new Set(builtIns.map(tab => tab.id))

interface TabOption {
  tab: FixedWorkspaceTabPreference
  index?: number
  ordinal?: number
}

function workspaceOptions(tabs: FixedWorkspaceTabPreference[]) {
  // A previously removed built-in can be selected again without pinning every missing page.
  const startup = new Map<string, TabOption>(builtIns.map(tab => [tab.id, { tab }]))
  const extra: TabOption[] = []
  let firstMain: TabOption | undefined
  tabs.forEach((tab, index) => {
    const option: TabOption = { tab, index }
    if (!builtInIds.has(tab.id)) {
      option.ordinal = extra.length + 1
      extra.push(option)
    }
    if (tab.windowLabel) startup.delete(tab.id)
    else {
      firstMain ??= option
      startup.set(tab.id, option)
    }
  })
  return { extra, startup, firstMain }
}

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
  const [startupOpen, setStartupOpen] = useState(false)
  const workbenches = useFixedTabWorkbenches(fixedWorkspaceTabs)
  const { extra, startup, firstMain } = useMemo(
    () => workspaceOptions(fixedWorkspaceTabs),
    [fixedWorkspaceTabs]
  )
  const current = startup.get(startupWorkspaceTabId) ?? firstMain ?? startup.values().next().value
  const titleFor = (tab: FixedWorkspaceTabPreference) => {
    if (tab.title && !builtInIds.has(tab.id)) return tab.title
    if (tab.kind === 'agent') return t('workbench.workspace_tab_agent')
    if (tab.kind === 'smart_app') return t('workbench.smart_apps_title')
    if (tab.kind === 'auxiliary')
      return tab.contentRoute === INTERACTIONS_PATH
        ? t('interactions.title')
        : t('workbench.workspace_tab_auxiliary')
    return t(`workbench.general_settings_default_workspace_tab_${tab.kind}`)
  }
  const labelFor = ({ tab, ordinal }: TabOption) =>
    ordinal ? `${ordinal}. ${titleFor(tab)}` : titleFor(tab)
  const move = (index: number, offset: number) => {
    const from = extra[index].index
    const to = extra[index + offset].index
    if (from === undefined || to === undefined) return
    void onSave(moveFixedTab(fixedWorkspaceTabs, from, to))
  }
  const startupLabel = t('workbench.general_settings_startup_workspace_tab')
  return (
    <>
      <SettingsRow
        label={startupLabel}
        description={t('workbench.general_settings_default_workspace_tab_description')}
        className="py-4"
        labelClassName="font-normal"
        children={
          <SelectRoot
            open={startupOpen}
            onOpenChange={setStartupOpen}
            disabled={disabled || !current}
            value={current?.tab.id ?? ''}
            onValueChange={id => {
              const option = id && startup.get(id)
              if (!option) return
              const tabs =
                option.index === undefined
                  ? [...fixedWorkspaceTabs, option.tab]
                  : fixedWorkspaceTabs
              void onSave(tabs, option.tab.id)
            }}
          >
            <SelectTrigger
              aria-label={startupLabel}
              data-testid="general-startup-workspace-tab"
              className="w-full md:w-[360px]"
            >
              <span className="min-w-0 flex-1 truncate text-left">
                {current && labelFor(current)}
              </span>
            </SelectTrigger>
            <SelectContent>
              {startupOpen &&
                Array.from(startup, ([id, option]) => (
                  <SelectItem key={id} value={id} data-testid={`general-fixed-tab-startup-${id}`}>
                    {labelFor(option)}
                  </SelectItem>
                ))}
            </SelectContent>
          </SelectRoot>
        }
      />
      <SettingsRow
        label={t('workbench.general_settings_fixed_workspace_tabs', '固定标签页')}
        description={t('workbench.general_settings_fixed_workspace_tabs_description')}
        className="py-4"
        labelClassName="font-normal"
        children={
          <div className="w-full space-y-2 md:w-[360px]" data-testid="general-fixed-tabs">
            {extra.map((option, index) => {
              const { tab } = option
              return (
                <div
                  key={tab.id}
                  data-testid={`general-fixed-tab-${tab.id}`}
                  className="flex min-h-11 items-center gap-1 rounded-lg border border-border bg-background px-2 md:h-9 md:min-h-0"
                >
                  <span className="min-w-0 flex-1 truncate text-sm">{labelFor(option)}</span>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`general-fixed-tab-up-${tab.id}`}
                    disabled={disabled || index === 0}
                    onClick={() => move(index, -1)}
                    className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted disabled:opacity-30 md:h-6 md:w-6"
                    aria-label={t('workbench.move_up', '上移')}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </ControlButton>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`general-fixed-tab-down-${tab.id}`}
                    disabled={disabled || index === extra.length - 1}
                    onClick={() => move(index, 1)}
                    className="flex h-11 w-11 items-center justify-center rounded hover:bg-muted disabled:opacity-30 md:h-6 md:w-6"
                    aria-label={t('workbench.move_down', '下移')}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </ControlButton>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`general-fixed-tab-remove-${tab.id}`}
                    disabled={disabled}
                    onClick={() =>
                      void onSave(fixedWorkspaceTabs.filter(item => item.id !== tab.id))
                    }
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
                const nextTab = workbenches.options.get(selectedValue)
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
                {workbenches.status === 'ready' && !workbenches.options.size && (
                  <SelectItem value="empty" disabled>
                    {t('workbench.general_settings_no_workbenches')}
                  </SelectItem>
                )}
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
    </>
  )
}
