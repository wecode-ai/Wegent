export const DRAWER_HEADER_HEIGHT = 64
export const DRAWER_HEADER_BUTTON_SIZE = 44
export const DRAWER_EDGE_INSET = 8
export const DRAWER_HEADER_HORIZONTAL_INSET = 16
export const DRAWER_DOCK_HORIZONTAL_INSET = 36
export const DRAWER_DOCK_HEIGHT = 48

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
