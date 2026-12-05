import {
  elementScroll,
  measureElement,
  observeElementOffset,
  observeElementRect,
  useVirtualizer,
  type Virtualizer,
  type VirtualizerOptions,
} from '@tanstack/react-virtual'
import {
  useCallback,
  useState,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
  type RefObject,
} from 'react'
import {
  CONVERSATION_SCROLL_WRITE_SOURCE,
  observeConversationScrollWrites,
  recordConversationScrollWrite,
  SCROLLBAR_DRAG_POSITION_EVENT,
} from './conversationScrollWrite'
import { onLayoutResizingSettled } from '../layoutResizing'

export type ConversationVirtualizer = Virtualizer<HTMLDivElement, HTMLElement>

interface Options extends Omit<
  VirtualizerOptions<HTMLDivElement, HTMLElement>,
  | 'getScrollElement'
  | 'observeElementRect'
  | 'observeElementOffset'
  | 'scrollToFn'
  | 'initialOffset'
> {
  scrollElementRef?: RefObject<HTMLDivElement | null>
  listRef: RefObject<HTMLDivElement | null>
  virtualizerRef?: RefObject<ConversationVirtualizer | null>
  initialDistanceFromBottomPx: number
  onScrollAdjustment?: (delta: number) => void
  scrollTailHeight?: number
}

/** Normal DOM coordinates. The list sizer excludes chrome already present in flow. */
export function useConversationVirtualizer({
  scrollElementRef,
  listRef,
  virtualizerRef,
  initialDistanceFromBottomPx,
  onScrollAdjustment,
  scrollTailHeight = 0,
  ...options
}: Options) {
  const [measurements] = useState(createListMeasurements)
  const subscribeMeasurements = useCallback(
    (listener: () => void) => measurements.subscribe(listener, listRef, scrollElementRef),
    [measurements, listRef, scrollElementRef]
  )
  const { prefix, viewportReady } = useSyncExternalStore(
    options.enabled ? subscribeMeasurements : noMeasurements,
    measurements.getSnapshot,
    () => EMPTY_MEASUREMENTS
  )
  const readOffsetRef = useRef<((offset: number) => void) | null>(null)
  const cancelRowMeasureSettleRef = useRef<(() => void) | null>(null)
  useLayoutEffect(
    () => () => {
      cancelRowMeasureSettleRef.current?.()
      cancelRowMeasureSettleRef.current = null
    },
    []
  )
  // A hidden pane has no scroll range and cannot establish an initial offset.
  const enabled = options.enabled && viewportReady
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    // Row measurements may compensate scroll and commit new layout synchronously.
    // Keep those writes together, outside the browser's ResizeObserver delivery.
    useAnimationFrameWithResizeObserver: true,
    useScrollendEvent: true,
    ...options,
    enabled,
    scrollMargin: prefix,
    paddingEnd: (options.paddingEnd ?? 0) + scrollTailHeight,
    getScrollElement: () => scrollElementRef?.current ?? null,
    measureElement: (element, entry, instance) => {
      const viewport = instance.scrollElement
      if (viewport?.dataset.layoutResizing === 'true') {
        const index = Number(element.dataset.index)
        const cached = instance.measurementsCache[index]?.size
        if (cached !== undefined) {
          if (!cancelRowMeasureSettleRef.current) {
            cancelRowMeasureSettleRef.current = onLayoutResizingSettled(viewport, () => {
              cancelRowMeasureSettleRef.current = null
              instance.measure()
            })
          }
          return cached
        }
      }
      // External scroll writes can precede native event delivery and row measurements.
      if (viewport && viewport.scrollTop !== instance.scrollOffset)
        readOffsetRef.current?.(viewport.scrollTop)
      return (options.measureElement ?? measureElement)(element, entry, instance)
    },
    observeElementRect: (instance, callback) => {
      const element = instance.scrollElement
      let cancelSettle: (() => void) | null = null
      let pendingRect: { width: number; height: number } | null = null
      const dispose = observeElementRect(instance, rect => {
        if (element?.dataset.layoutResizing === 'true') {
          pendingRect = rect
          if (!cancelSettle) {
            cancelSettle = onLayoutResizingSettled(element, () => {
              cancelSettle = null
              const next = pendingRect ?? {
                width: element.clientWidth,
                height: element.clientHeight,
              }
              pendingRect = null
              callback(next)
              instance.measure()
            })
          }
          return
        }
        pendingRect = null
        callback(rect)
      })
      return () => {
        cancelSettle?.()
        cancelSettle = null
        pendingRect = null
        dispose?.()
      }
    },
    observeElementOffset: (instance, callback) => {
      let acknowledgedOffset: number | undefined
      let pendingOffset: number | undefined
      let settleObserver: MutationObserver | null = null
      const element = instance.scrollElement
      const deferUntilSettled = () => {
        if (!element || settleObserver || typeof MutationObserver === 'undefined') return
        const observer = new MutationObserver(() => {
          if (element.dataset.layoutResizing === 'true') return
          observer.disconnect()
          if (settleObserver === observer) settleObserver = null
          acknowledgedOffset = undefined
          acknowledge(element.scrollTop)
          instance.measure()
        })
        settleObserver = observer
        observer.observe(element, {
          attributes: true,
          attributeFilter: ['data-layout-resizing'],
        })
      }
      const acknowledge = (offset: number) => {
        if (element?.dataset.layoutResizing === 'true') {
          deferUntilSettled()
          return
        }
        if (acknowledgedOffset === offset) return
        acknowledgedOffset = offset
        callback(offset, false)
      }
      readOffsetRef.current = acknowledge
      const dispose = observeElementOffset(instance, (offset, scrolling) => {
        if (element?.dataset.layoutResizing === 'true') {
          deferUntilSettled()
          return
        }
        // A native echo of an instant write must not start another scroll cycle.
        if (acknowledgedOffset === offset) return
        acknowledgedOffset = undefined
        callback(offset, scrolling)
      })
      const updateDragOffset = () => {
        pendingOffset = undefined
        acknowledgedOffset = undefined
        if (element) callback(element.scrollTop, true)
      }
      element?.addEventListener(SCROLLBAR_DRAG_POSITION_EVENT, updateDragOffset)
      const stopObservingWrites = element
        ? observeConversationScrollWrites(element, offset => {
            if (element.dataset.layoutResizing === 'true') {
              deferUntilSettled()
              return
            }
            // A single layout commit can restore a distance and then correct
            // to an anchor. Publish only the settled position after the commit.
            const scheduled = pendingOffset !== undefined
            pendingOffset = offset
            if (scheduled) return
            queueMicrotask(() => {
              const settledOffset = pendingOffset
              pendingOffset = undefined
              if (settledOffset !== undefined && settledOffset === element.scrollTop) {
                acknowledge(settledOffset)
              }
            })
          })
        : undefined
      return () => {
        readOffsetRef.current = null
        pendingOffset = undefined
        settleObserver?.disconnect()
        settleObserver = null
        element?.removeEventListener(SCROLLBAR_DRAG_POSITION_EVENT, updateDragOffset)
        stopObservingWrites?.()
        dispose?.()
      }
    },
    initialOffset: () =>
      Math.max(
        0,
        Array.from({ length: options.count }, (_, index) => options.estimateSize(index)).reduce(
          (sum, size) => sum + size,
          (options.paddingStart ?? 0) + Math.max(0, options.count - 1) * (options.gap ?? 0)
        ) +
          (options.paddingEnd ?? 0) +
          scrollTailHeight +
          prefix -
          (scrollElementRef?.current?.clientHeight ?? 0) -
          initialDistanceFromBottomPx
      ),
    scrollToFn: (offset, settings, instance) => {
      const element = instance.scrollElement
      const before = element?.scrollTop ?? 0
      if (element)
        recordConversationScrollWrite(
          element,
          CONVERSATION_SCROLL_WRITE_SOURCE.virtualizerOffset,
          offset + (settings.adjustments ?? 0),
          () => elementScroll(offset, settings, instance)
        )
      const after = element?.scrollTop ?? before
      // Attribute our write before offset observers can synchronously restore a reader anchor.
      onScrollAdjustment?.(after - before)
      // Instant writes have already landed. A native scroll event can be delayed
      // or absent, so acknowledge the actual offset before the next commit.
      if (element && settings.behavior !== 'smooth') readOffsetRef.current?.(after)
    },
  })

  useLayoutEffect(() => {
    if (virtualizerRef) virtualizerRef.current = enabled ? virtualizer : null
    return () => {
      virtualizer.cancelScroll()
      if (virtualizerRef?.current === virtualizer) virtualizerRef.current = null
    }
  }, [enabled, virtualizer, virtualizerRef])

  return {
    virtualizer,
    tailHeight: scrollTailHeight,
    scrollMargin: prefix,
    viewportReady,
  }
}

const EMPTY_MEASUREMENTS = { prefix: 0, viewportReady: false }
const noMeasurements = () => () => {}

function createListMeasurements() {
  let snapshot = { prefix: 0, viewportReady: false }
  let previousList: HTMLDivElement | null = null
  let previousViewport: HTMLDivElement | null = null
  return {
    getSnapshot: () => snapshot,
    subscribe(
      listener: () => void,
      listRef: RefObject<HTMLDivElement | null>,
      scrollRef?: RefObject<HTMLDivElement | null>
    ) {
      const list = listRef.current
      const viewport = scrollRef?.current
      if (!list || !viewport || !viewport.contains(list)) {
        previousList = null
        previousViewport = null
        if (snapshot.prefix !== 0 || snapshot.viewportReady) {
          snapshot = { prefix: 0, viewportReady: false }
          listener()
        }
        return () => {}
      }
      let active = true
      let resetReadiness = list !== previousList || viewport !== previousViewport
      previousList = list
      previousViewport = viewport
      let settleObserver: MutationObserver | null = null
      const update = () => {
        if (!active) return
        if (viewport.dataset.layoutResizing === 'true') {
          if (!settleObserver && typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(() => {
              if (viewport.dataset.layoutResizing === 'true') return
              observer.disconnect()
              if (settleObserver === observer) settleObserver = null
              update()
            })
            settleObserver = observer
            observer.observe(viewport, {
              attributes: true,
              attributeFilter: ['data-layout-resizing'],
            })
          }
          return
        }
        const prefix = Math.max(
          0,
          Math.round(
            list.getBoundingClientRect().top -
              viewport.getBoundingClientRect().top +
              viewport.scrollTop
          )
        )
        const viewportReady =
          (!resetReadiness && snapshot.viewportReady) || viewport.clientHeight > 0
        resetReadiness = false
        if (prefix === snapshot.prefix && viewportReady === snapshot.viewportReady) return
        snapshot = { prefix, viewportReady }
        listener()
      }
      update()
      const observer = new ResizeObserver(update)
      observer.observe(viewport)
      for (
        let node: HTMLElement | null = list;
        node && node !== viewport;
        node = node.parentElement
      ) {
        observer.observe(node)
        if (node.nextElementSibling) observer.observe(node.nextElementSibling)
      }
      return () => {
        active = false
        settleObserver?.disconnect()
        settleObserver = null
        observer.disconnect()
      }
    },
  }
}
