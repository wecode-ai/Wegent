const unit = 4
const horizontalPadding = 2 * unit
const verticalPadding = 2 * unit
const titleLineHeight = 5 * unit
const iconSize = 4 * unit
const iconGap = 2 * unit
const actionSize = 11 * unit

export const conversationListLayout = {
  gutter: unit,
  horizontalPadding,
  verticalPadding,
  titleLineHeight,
  rowHeight: titleLineHeight + 2 * verticalPadding,
  iconSize,
  iconGap,
  leadingInset: unit + horizontalPadding,
  nestedGutter: unit + iconSize + iconGap,
  projectGap: 2 * unit,
  sectionGap: 3 * unit,
  actionSize,
} as const

export const DRAWER_HEADER_HEIGHT = 16 * unit
export const DRAWER_HEADER_BUTTON_SIZE = actionSize
export const DRAWER_EDGE_INSET = 2 * unit
export const DRAWER_HEADER_HORIZONTAL_INSET = 4 * unit
export const DRAWER_DOCK_HORIZONTAL_INSET = 9 * unit
export const DRAWER_DOCK_HEIGHT = 12 * unit

const headerButtonInset = (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2

export function drawerTopPadding(safeAreaTop: number): number {
  return Math.max(safeAreaTop - headerButtonInset, DRAWER_EDGE_INSET)
}

export function drawerBottomOffset(safeAreaBottom: number, keyboardVisible: boolean): number {
  if (keyboardVisible) return DRAWER_EDGE_INSET
  return Math.max(safeAreaBottom, DRAWER_EDGE_INSET)
}

export function sidebarDrawerWidth(windowWidth: number): number {
  return Math.min(360, Math.max(260, Math.round(windowWidth * 0.78)))
}
