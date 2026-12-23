import { cn } from '@/lib/utils'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from './DesktopTopBar'

export const PANE_HEADER_BUTTON_CLASS = cn(
  DESKTOP_TOP_BAR_BUTTON_CLASS,
  'md:h-7 md:w-7 aria-expanded:bg-muted aria-expanded:text-text-primary keyboard:focus-visible:ring-inset'
)

export const PANE_MENU_ITEM_CLASS =
  'gap-1.5 px-2 py-1 [&>svg:first-child]:text-text-secondary [&[data-highlighted]>svg:first-child]:text-text-primary'
