import { cn } from '@/lib/utils'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from './DesktopTopBar'

export const PANE_HEADER_BUTTON_CLASS = cn(
  DESKTOP_TOP_BAR_BUTTON_CLASS,
  'md:h-7 md:w-7 aria-expanded:bg-muted aria-expanded:text-text-primary keyboard:focus-visible:ring-inset'
)

export const SIDEBAR_HEADER_ICON_BUTTON_CLASS = cn(
  DESKTOP_TOP_BAR_BUTTON_CLASS,
  'md:h-7 md:w-7 hover:bg-sidebar-hover hover:text-sidebar-text-primary active:bg-sidebar-active focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus wework:keyboard:focus-visible:ring-blue-500'
)

export const PANE_MENU_ITEM_CLASS =
  'gap-1.5 px-2 py-1 [&>svg:first-child]:text-text-secondary [&[data-highlighted]>svg:first-child]:text-text-primary'
