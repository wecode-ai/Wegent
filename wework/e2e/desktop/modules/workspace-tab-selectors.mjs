// The right panel can render its tabs inline or portal them into the window
// header. Retained workspace surfaces and portal owners are both hidden.
export const RIGHT_TAB_BAR =
  '[data-testid="right-workspace-tabbar"]:not([inert] *, [hidden] *, [aria-hidden="true"] *)'
export const FILE_TABS = `${RIGHT_TAB_BAR} [data-testid^="right-workspace-file-tab"][role="tab"]`
