import type { RefObject } from 'react'
import { SIDEBAR_VIEWS, type SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'

const timing = { duration: 300, easing: 'cubic-bezier(0.32, 0, 0.2, 1)', id: 'workspace-indicator' }
let interrupt: (() => void) | undefined

export function switchWorkspaceView(
  navigation: RefObject<HTMLElement | null>,
  current: SidebarView | null,
  next: SidebarView,
  select: () => void
) {
  const source = navigation.current
  const host = source?.closest<HTMLElement>('.workspace-route-host')
  const strip = source?.querySelector<HTMLElement>('.workspace-view-strip')
  const line = host?.querySelector<HTMLElement>(':scope > .workspace-view-indicator')
  const tabs = strip?.querySelectorAll<HTMLElement>('.workspace-view-tab')
  const start = current && tabs?.[SIDEBAR_VIEWS.indexOf(current)]
  const end = tabs?.[SIDEBAR_VIEWS.indexOf(next)]
  if (
    !start ||
    !end ||
    !source ||
    !host ||
    !strip ||
    !current ||
    !line?.animate ||
    (current === next && !interrupt) ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    interrupt?.()
    select()
    return
  }

  // Measure once before writing styles. The source tab may disappear during select().
  const origin = host.getBoundingClientRect()
  const keyframe = (element: HTMLElement) => {
    const { left, width } = element.getBoundingClientRect()
    return { transform: `translate(${left + width / 2 - origin.left}px, -100%) translateX(-50%)` }
  }
  const from = keyframe(interrupt ? line : start)
  const to = keyframe(end)
  const bottom = strip.getBoundingClientRect().bottom
  interrupt?.()
  line.style.top = `${bottom - origin.top}px`
  host.dataset.viewSliding = ''
  const slide = line.animate([from, to], { ...timing, fill: 'both' })

  // The loaded sidebar can replace the loading view before the deferred selection.
  const panel = source.closest('[data-workspace-tab-content]')
  const url = window.location.href
  let selected = false
  let timer: number | undefined
  // Present the first frame before the router's synchronous React commit.
  const frame = requestAnimationFrame(() => {
    timer = window.setTimeout(() => {
      const owner = navigation.current ?? panel
      if (!owner?.isConnected || owner.closest('[inert]') || url !== window.location.href) {
        stop()
        return
      }
      try {
        select()
      } finally {
        selected = true
        if (slide.playState === 'finished') stop()
      }
      host.animate([{ opacity: 0.9 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' })
    }, 0)
  })

  const stop = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    slide.onfinish = null
    slide.cancel()
    if (interrupt === stop) {
      delete host.dataset.viewSliding
      interrupt = undefined
    }
  }
  interrupt = stop
  // A busy renderer may finish the animation before the deferred click runs.
  slide.onfinish = () => {
    if (selected) stop()
  }
}
