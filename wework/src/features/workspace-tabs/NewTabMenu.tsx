import { memo, useRef, useSyncExternalStore } from 'react'
import { Bot, Boxes, CheckSquare2, CloudOff, Columns3, Plus } from 'lucide-react'
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from '@wegent/collaboration/controls/MenuParts'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import {
  PANE_HEADER_BUTTON_CLASS,
  PANE_MENU_ITEM_CLASS,
} from '@/components/layout/paneHeaderStyles'
import { Tooltip } from '@/components/ui/tooltip'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import { dshWorkspaceTabRoute, dshWorkspaceTabs } from '@/features/dsh-runtime/dshWorkspaceTabs'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { openRuntimeInteractionsTab } from '@/features/notifications/runtimeInteractionsNavigation'
import { useTranslation } from '@/hooks/useTranslation'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import { WorkbenchMenuItems } from './WorkbenchLauncher'
import type { WorkspaceTabKind } from './workspaceTabs'
import { useWorkspaceTabs } from './workspaceTabsContextValue'
import { openWorkspaceTool, useWorkspaceTools } from './workspaceTools'

export function WorkspaceConnectionDialog({ onClose }: { onClose: () => void }) {
  return (
    <CloudConnectionDialog
      open
      onlineCloudDeviceCount={0}
      onClose={onClose}
      onOpenSettings={() => {
        onClose()
        navigateTo('/settings/connections')
      }}
    />
  )
}

interface NewTabMenuProps {
  availableKinds: readonly WorkspaceTabKind[]
  unified: boolean
  agentAvailable: boolean
  onUnavailableAgent: () => void
}

export const NewTabMenu = memo(function NewTabMenu(props: NewTabMenuProps) {
  const { t } = useTranslation('common')
  const label = t('workbench.workspace_tab_new')
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <Menu itemShortcuts={false}>
      <Tooltip label={label} testId="workspace-tab-add-tooltip">
        <MenuTrigger
          ref={trigger}
          data-testid="workspace-tab-add"
          aria-label={label}
          className={cn(PANE_HEADER_BUTTON_CLASS, 'ml-1')}
        >
          <Plus aria-hidden="true" />
        </MenuTrigger>
      </Tooltip>
      <MenuContent
        data-testid="workspace-tab-add-menu"
        data-embedded-browser-occlusion
        aria-label={label}
        side="bottom"
        align="start"
        finalFocus={() => trigger.current}
        className={cn(controlPopup, 'max-h-[var(--available-height)] w-56')}
      >
        <NewTabItems {...props} />
      </MenuContent>
    </Menu>
  )
})

function NewTabItems({
  availableKinds,
  agentAvailable,
  onUnavailableAgent,
  unified,
}: NewTabMenuProps) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const tabs = [
    ['task', CheckSquare2, t('workbench.workspace_tab_task')],
    ['board', Columns3, t('workbench.workspace_tab_board')],
    ['agent', agentAvailable ? Bot : CloudOff, t('workbench.workspace_tab_agent')],
  ] as const
  const pending = t('interactions.title')
  return (
    <>
      {tabs.map(
        ([kind, Icon, title]) =>
          availableKinds.includes(kind) && (
            <MenuItem
              key={kind}
              value={kind}
              data-testid={`workspace-tab-add-${kind}`}
              className={PANE_MENU_ITEM_CLASS}
              onSelect={() => {
                if (kind === 'agent' && !agentAvailable) onUnavailableAgent()
                else workspace.openTab(kind)
              }}
            >
              <Icon className="size-4" aria-hidden="true" />
              {title}
            </MenuItem>
          )
      )}
      {availableKinds.includes('auxiliary') && (
        <>
          <MenuItem
            value="pending"
            data-testid="workspace-tab-add-pending-interactions"
            className={PANE_MENU_ITEM_CLASS}
            onSelect={() => openRuntimeInteractionsTab(workspace, pending)}
          >
            <CheckSquare2 className="size-4" aria-hidden="true" />
            {pending}
          </MenuItem>
          <ToolTabItems unified={unified} />
        </>
      )}
    </>
  )
}

function ToolTabItems({ unified }: { unified: boolean }) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const experimental = useExperimentalFeaturesEnabled()
  const tools = useWorkspaceTools(experimental)
  const registered = useSyncExternalStore(dshWorkspaceTabs.subscribe, dshWorkspaceTabs.getTabs)
  const entries = unified ? tools.launcher : []
  return (
    <>
      {(entries.length > 0 || registered.length > 0) && <MenuSeparator />}
      {entries.map(item => {
        const title = t(item.labelKey ?? item.id, item.label)
        return (
          <MenuItem
            key={item.id}
            value={'tool-' + item.id}
            data-testid={'workspace-tab-add-tool-' + item.id}
            className={PANE_MENU_ITEM_CLASS}
            onSelect={() => openWorkspaceTool(workspace, item.path, title)}
          >
            <DshIcon name={item.icon} aria-hidden="true" className="size-4 shrink-0" />
            {title}
          </MenuItem>
        )
      })}
      {registered.map(({ id, title }) => (
        <MenuItem
          key={id}
          value={'dsh-' + id}
          data-testid={'workspace-tab-add-dsh-' + id}
          className={PANE_MENU_ITEM_CLASS}
          onSelect={() => openWorkspaceTool(workspace, dshWorkspaceTabRoute(id), title)}
        >
          <Boxes className="size-4 shrink-0" aria-hidden="true" />
          {title}
        </MenuItem>
      ))}
      {isDesktopRuntime() && (
        <>
          {!unified && <MenuSeparator />}
          <WorkbenchMenuItems variant={unified ? 'new-tab' : 'compact'} />
        </>
      )}
    </>
  )
}
