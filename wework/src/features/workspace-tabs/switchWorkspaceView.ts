import type { RefObject } from 'react'

// Skipping a browser transition does not cancel its pending update callback.
let selection = 0

export function switchWorkspaceView(navigation: RefObject<HTMLElement | null>, select: () => void) {
  const request = ++selection
  if (
    !document.startViewTransition ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    select()
    return
  }

  const origin = window.location.href
  // A view can replace its loading sidebar before the snapshot completes.
  // The originating panel owns the selection across that handoff.
  const panel = navigation.current?.closest<HTMLElement>('[data-workspace-tab-content]')
  // Limit style invalidation to the snapshot owner, including on rapid switches.
  const host = navigation.current?.closest<HTMLElement>('.workspace-route-host')
  if (host) host.dataset.workspaceOutgoing = String(request)
  const transition = document.startViewTransition({
    types: ['workspace-view'],
    update() {
      // Snapshot only the outgoing route. Capturing the destination as well
      // takes its controls out of hit testing until the crossfade finishes.
      if (host?.dataset.workspaceOutgoing === String(request)) delete host.dataset.workspaceOutgoing
      const source = navigation.current ?? panel
      if (
        request !== selection ||
        origin !== window.location.href ||
        !source?.isConnected ||
        source.closest('[inert]')
      )
        return
      select()
    },
  })
  // An interruption rejects ready, but navigation is independent of animation.
  void transition.ready.catch(() => {})
}
