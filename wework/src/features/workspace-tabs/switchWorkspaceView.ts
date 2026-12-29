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
  const transition = document.startViewTransition({
    types: ['workspace-view', 'workspace-outgoing'],
    update() {
      // Snapshot only the outgoing route. Capturing the destination as well
      // takes its controls out of hit testing until the crossfade finishes.
      transition.types.delete('workspace-outgoing')
      const source = navigation.current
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
