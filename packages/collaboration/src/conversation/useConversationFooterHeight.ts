import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { findLayoutResizingHost, onLayoutResizingSettled } from '../layoutResizing'

/** Measure replaced footer nodes once; their observer owns subsequent size changes. */
export function useConversationFooterHeight(
  contentRef: RefObject<HTMLDivElement | null>,
  stickyRef: RefObject<HTMLDivElement | null>,
): number {
  const [height, setHeight] = useState(0)
  const observed = useRef<{
    content: HTMLDivElement | null
    sticky: HTMLDivElement | null
    observer: ResizeObserver | null
    cancelSettle: (() => void) | null
  } | null>(null)

  useLayoutEffect(() => {
    const content = contentRef.current
    const sticky = stickyRef.current
    if (
      observed.current?.content === content &&
      observed.current?.sticky === sticky
    )
      return
    observed.current?.cancelSettle?.()
    observed.current?.observer?.disconnect()
    const measure = () =>
      setHeight((content?.offsetHeight ?? 0) + (sticky?.offsetHeight ?? 0))
    measure()
    const entry: {
      content: HTMLDivElement | null
      sticky: HTMLDivElement | null
      observer: ResizeObserver | null
      cancelSettle: (() => void) | null
    } = { content, sticky, observer: null, cancelSettle: null }
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            const resizingHost = findLayoutResizingHost(sticky ?? content)
            if (resizingHost) {
              if (!entry.cancelSettle) {
                entry.cancelSettle = onLayoutResizingSettled(
                  resizingHost,
                  () => {
                    entry.cancelSettle = null
                    measure()
                  },
                  { staggerFrame: true }
                )
              }
              return
            }
            measure()
          })
    entry.observer = observer
    if (content) observer?.observe(content)
    if (sticky) observer?.observe(sticky)
    observed.current = entry
  })
  useLayoutEffect(
    () => () => {
      observed.current?.cancelSettle?.()
      observed.current?.observer?.disconnect()
      observed.current = null
    },
    [],
  )
  return height
}
