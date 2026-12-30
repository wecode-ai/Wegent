import { memo, useCallback, useRef, type ComponentType } from 'react'
import { useMutationEvent } from '@wegent/collaboration/dom-events'
import { WEWORK_DSH_SLOTS, type WeworkDshSlotEntry } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

interface BrowserPageEntry extends WeworkDshSlotEntry {
  pages: readonly string[]
  component: ComponentType<{ reload(): void }>
}

const indexes = new WeakMap<readonly BrowserPageEntry[], Map<string, BrowserPageEntry[]>>()

function indexContributions(entries: readonly BrowserPageEntry[]) {
  const cached = indexes.get(entries)
  if (cached) return cached
  const byLocation = new Map<string, BrowserPageEntry[]>()
  for (const entry of entries) {
    if (!Array.isArray(entry.pages) || typeof entry.component !== 'function') continue
    for (const page of new Set(entry.pages)) {
      const matches = byLocation.get(page)
      if (matches) matches.push(entry)
      else byLocation.set(page, [entry])
    }
  }
  indexes.set(entries, byLocation)
  return byLocation
}

// Match only the active HTTPS page. Never forward its URL, query or fragment.
export const DshBrowserPageSurface = memo(function DshBrowserPageSurface({
  url,
  reload,
  onCoverChange,
}: {
  url: string
  reload: () => void
  onCoverChange: (visible: boolean) => void
}) {
  const entries = useDshSlotEntries<BrowserPageEntry>(WEWORK_DSH_SLOTS.browserPage)
  const pages = indexContributions(entries)
  const page = pages.size ? URL.parse(url) : null
  const matches = page?.protocol === 'https:' ? pages.get(page.origin + page.pathname) : undefined
  const surface = useRef<HTMLDivElement>(null)
  useMutationEvent(surface, () => onCoverChange(Boolean(surface.current?.childElementCount)), {
    enabled: Boolean(matches),
    childList: true,
  })
  // The Electron guest lives outside this stacking context. Hide only this
  // panel's guest while a contribution actually renders, including late mounts.
  const bindSurface = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      surface.current = node
      onCoverChange(node.childElementCount > 0)
      return () => {
        surface.current = null
        onCoverChange(false)
      }
    },
    [onCoverChange]
  )
  if (!matches) return null
  return (
    <div
      ref={bindSurface}
      data-testid="browser-page-contribution"
      className="absolute inset-0 z-10 grid place-items-center overflow-auto bg-background p-4 empty:hidden [&>*]:w-full [&>*]:max-w-sm"
    >
      {matches.map(({ id, component: Component }) => (
        <Component key={id} reload={reload} />
      ))}
    </div>
  )
})
