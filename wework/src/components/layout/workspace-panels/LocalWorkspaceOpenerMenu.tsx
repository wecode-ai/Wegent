import { useTranslation } from '@/hooks/useTranslation'
import {
  localWorkspaceOpenerLabel,
  type LocalWorkspaceOpenerId,
} from '@/lib/local-workspace-openers'
import type { LocalWorkspaceOpenerAvailability } from '@/lib/local-terminal'
import { getPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from '@wegent/collaboration/controls/MenuParts'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import {
  Check,
  ChevronDown,
  Code2,
  Folder,
  FolderOpen,
  Loader2,
  Monitor,
  Plus,
  Settings2,
  SquareTerminal,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { PANE_HEADER_BUTTON_CLASS, PANE_MENU_ITEM_CLASS } from '../paneHeaderStyles'

interface WorkspaceOpenerPickerProps {
  local: boolean
  ideUnavailable?: boolean
  showFolder?: boolean
  disabled?: boolean
  initialLoading: boolean
  onBrowseFiles?: () => void
  catalog: readonly LocalWorkspaceOpenerAvailability[]
  currentOpener: LocalWorkspaceOpenerId | null
  onChooseOther?: () => void | Promise<void>
  onManage?: () => void
  onOpen?: () => void | Promise<void>
  onSelect: (opener: LocalWorkspaceOpenerId) => void | Promise<void>
}

export function WorkspaceOpenerPicker({
  local,
  ideUnavailable,
  showFolder,
  disabled,
  initialLoading,
  onBrowseFiles,
  catalog,
  currentOpener,
  onChooseOther,
  onManage,
  onOpen,
  onSelect,
}: WorkspaceOpenerPickerProps) {
  const { t } = useTranslation('common')
  const openers = local ? catalog : []
  const ariaLabel = local
    ? t('workbench.choose_project_ide')
    : t('workbench.open_workspace_location')
  const prefix = local ? 'open-local-workspace' : 'open-remote-workspace'
  const showChooseOther = local && getPlatform() === 'win' && onChooseOther != null
  return (
    <Menu
      onOpenChange={next => {
        if (next && local) void onOpen?.()
      }}
    >
      <MenuTrigger
        render={<button type="button" />}
        data-testid={prefix + '-picker-button'}
        disabled={disabled}
        aria-busy={(local && initialLoading) || undefined}
        aria-label={ariaLabel}
        className={cn(
          PANE_HEADER_BUTTON_CLASS,
          'min-w-7 gap-1 px-1 text-sm font-medium text-text-primary outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus md:w-auto md:px-1.5 [&>svg:last-child]:size-3.5 [&>svg:last-child]:text-text-secondary'
        )}
        onClick={event => event.stopPropagation()}
      >
        {showFolder && <FolderOpen aria-hidden="true" />}
        <span
          data-testid="open-workspace-location-label"
          className="whitespace-nowrap max-md:sr-only"
        >
          {t('workbench.open_workspace_location')}
        </span>
        <ChevronDown aria-hidden="true" />
      </MenuTrigger>
      <MenuContent
        data-testid={prefix + '-picker-menu'}
        aria-label={ariaLabel}
        side="bottom"
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          controlPopup,
          'flex w-60 flex-col overflow-hidden [--dsw-focus-ring-color:transparent]'
        )}
      >
        {local && initialLoading && (
          <div role="status" className="flex items-center gap-1.5 p-2 text-sm text-text-secondary">
            <Loader2 className="size-4 animate-spin" />
            {t('workbench.workspace_file_loading_openers')}
          </div>
        )}
        {ideUnavailable && (
          <div className="px-2 py-1.5 text-xs text-text-secondary">
            {t('workbench.project_ide_unavailable_tooltip')}
          </div>
        )}
        {openers.length > 0 && (
          <>
            <div className="shrink-0 px-2 py-1.5 text-xs text-text-secondary">
              {t('workbench.opener_preference_hint')}
            </div>
            <div
              role="presentation"
              className="min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:thin]"
            >
              {openers.map(opener => {
                const label = localWorkspaceOpenerLabel(opener, t)
                return (
                  <MenuItem
                    key={opener.id}
                    value={opener.id}
                    aria-current={opener.id === currentOpener || undefined}
                    render={<button type="button" />}
                    data-testid={'open-local-workspace-option-' + opener.id}
                    onSelect={() => void onSelect(opener.id)}
                    className={PANE_MENU_ITEM_CLASS}
                  >
                    <LocalWorkspaceOpenerIcon
                      opener={opener.id}
                      iconDataUrl={opener.iconDataUrl}
                      className="size-4 shrink-0 rounded border-0 shadow-none"
                    />
                    <Tooltip label={label} onlyWhenTruncated="not-full">
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                    </Tooltip>
                    {opener.id === currentOpener && (
                      <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                  </MenuItem>
                )
              })}
            </div>
            {(onManage || showChooseOther) && <MenuSeparator className="shrink-0" />}
          </>
        )}
        {!local && onBrowseFiles && (
          <MenuItem
            value="files"
            data-testid="open-remote-workspace-files"
            onSelect={onBrowseFiles}
            className={PANE_MENU_ITEM_CLASS}
          >
            <FolderOpen className="size-4 shrink-0" aria-hidden="true" />
            {t('workbench.open_workspace_files')}
          </MenuItem>
        )}
        {local && onManage != null && (
          <MenuItem
            value="manage-openers"
            render={<button type="button" />}
            data-testid="open-local-workspace-manage-button"
            onSelect={onManage}
            className={PANE_MENU_ITEM_CLASS}
          >
            <Settings2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t('workbench.opener_manage')}
          </MenuItem>
        )}
        {showChooseOther && (
          <MenuItem
            value="choose-other"
            render={<button type="button" />}
            data-testid="open-local-workspace-choose-other-button"
            onSelect={onChooseOther}
            className={PANE_MENU_ITEM_CLASS}
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t('workbench.opener_choose_other')}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  )
}

export function LocalWorkspaceOpenerIcon({
  opener,
  iconDataUrl,
  className,
}: {
  opener: LocalWorkspaceOpenerId
  iconDataUrl?: string
  className?: string
}) {
  const wrapperClassName = cn(
    'inline-flex items-center justify-center overflow-hidden rounded-md border border-border/50 shadow-sm wework:border-black/5',
    className
  )

  if (iconDataUrl) {
    return (
      <span className={cn(wrapperClassName, 'bg-background')} aria-hidden="true">
        <img src={iconDataUrl} alt="" className="h-full w-full object-contain" draggable={false} />
      </span>
    )
  }

  if (opener === 'vscode' || opener === 'vscode-insiders') {
    const color = opener === 'vscode' ? '#1f7fbf' : '#4aa99d'
    return (
      <span className={cn(wrapperClassName, 'bg-background')} aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" className="h-full w-full" aria-hidden="true">
          <path
            data-testid="local-workspace-vscode-mark"
            d="M18.5 2.5 10.8 9.9 5.4 5.7 2 7.4v9.2l3.4 1.7 5.4-4.2 7.7 7.4 3.5-1.8V4.3l-3.5-1.8ZM5.4 15.7V8.3l4.2 3.7-4.2 3.7Zm12.9 2.1-6.5-5.8 6.5-5.8v11.6Z"
            fill={color}
            fillRule="evenodd"
          />
        </svg>
      </span>
    )
  }

  if (opener === 'vscodium') {
    return (
      <span className={cn(wrapperClassName, 'bg-[#f2f7fb]')} aria-hidden="true">
        <Code2 className="h-3.5 w-3.5 text-[#0f76c7]" />
      </span>
    )
  }

  return (
    <span className={cn(wrapperClassName, openerIconBackground(opener))} aria-hidden="true">
      {openerIconContent(opener)}
    </span>
  )
}

function openerIconBackground(opener: LocalWorkspaceOpenerId): string {
  switch (opener) {
    case 'cursor':
      return 'bg-[#505050] text-white'
    case 'zed':
      return 'bg-[#303641] text-white'
    case 'neovide':
      return 'bg-[#334155] text-white'
    case 'rex':
      return 'bg-[#111827] text-white'
    case 'emacs':
      return 'bg-[#6d4b9b] text-white'
    case 'macvim':
      return 'bg-[#2f7d4e] text-white'
    case 'sublime-text':
      return 'bg-[#5b5f64] text-[#ffb64a]'
    case 'windsurf':
      return 'bg-[#f7f7f4] text-[#4d4d4d]'
    case 'file-manager':
      return 'bg-[#5aa9ff] text-white'
    case 'terminal':
    case 'cmd':
    case 'powershell':
      return 'bg-[#525252] text-white'
    case 'iterm2':
      return 'bg-[#3a3541] text-[#67e887]'
    case 'ghostty':
      return 'bg-[#5969a6] text-white'
    case 'warp':
      return 'bg-[#e6e8eb] text-[#4f5357]'
    case 'xcode':
      return 'bg-[#49b9f2] text-white'
    case 'android-studio':
      return 'bg-white text-[#3f82f8]'
    case 'intellij-idea':
    case 'pycharm':
    case 'webstorm':
    case 'goland':
    case 'clion':
    case 'rider':
    case 'phpstorm':
      return 'bg-gradient-to-br from-[#ff6b3d] via-[#d642e9] to-[#2f7df6] text-white'
    case 'visual-studio':
      return 'bg-[#6d3fb3] text-white'
    case 'bbedit':
      return 'bg-[#4f5c66] text-white'
    case 'nova':
      return 'bg-[#6f58c9] text-white'
    default:
      return 'bg-[#f2f7fb] text-[#007ACC]'
  }
}

function openerIconContent(opener: LocalWorkspaceOpenerId): ReactNode {
  switch (opener) {
    case 'file-manager':
      return <Folder className="h-3.5 w-3.5" />
    case 'rex':
    case 'terminal':
    case 'cmd':
    case 'powershell':
    case 'iterm2':
    case 'ghostty':
    case 'warp':
      return <SquareTerminal className="h-3.5 w-3.5" />
    case 'xcode':
    case 'android-studio':
    case 'intellij-idea':
    case 'pycharm':
    case 'webstorm':
    case 'goland':
    case 'clion':
    case 'rider':
    case 'phpstorm':
    case 'visual-studio':
      return <Monitor className="h-3.5 w-3.5" />
    case 'cursor':
    case 'sublime-text':
    case 'windsurf':
      return <Code2 className="h-3.5 w-3.5" />
    default:
      return <Code2 className="h-3.5 w-3.5" />
  }
}
