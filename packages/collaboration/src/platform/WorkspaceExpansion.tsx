// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState, useCallback, useSyncExternalStore } from 'react'
import { ChevronRight, Pin } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'

type Expansion = ReturnType<typeof createExpansionStore>

// Parent sections unmount their children. Keep preferences until this sidebar changes account.
export function createExpansionStore(scope: string) {
  const cache = new Map<string, boolean | undefined>()
  const listeners = new Map<string, Set<() => void>>()
  return {
    subscribe(key: string, notify: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>()
      listeners.set(key, group)
      group.add(notify)
      return () => {
        group.delete(notify)
        if (!group.size) listeners.delete(key)
      }
    },
    prefix: 'collaboration-expansion:' + encodeURIComponent(scope) + ':',
    read(key: string) {
      if (cache.has(key)) return cache.get(key)
      let preference: boolean | undefined
      try {
        const value = window.localStorage.getItem(key)
        if (value === 'true' || value === 'false') preference = value === 'true'
      } catch {
        // Storage may be unavailable in restricted browser contexts.
      }
      cache.set(key, preference)
      return preference
    },
    write(key: string, expanded: boolean) {
      cache.set(key, expanded)
      for (const listener of listeners.get(key) ?? []) listener()
      try {
        window.localStorage.setItem(key, String(expanded))
      } catch {
        // The in-memory preference still survives section toggles.
      }
    },
  }
}

export function WorkspaceExpansion({
  expansion,
  storageKey,
  defaultExpanded,
  children,
}: {
  expansion: Expansion
  storageKey: string
  defaultExpanded: boolean
  children: (expanded: boolean, toggle: () => void) => React.ReactNode
}) {
  const subscribe = useCallback(
    (notify: () => void) => expansion.subscribe(storageKey, notify),
    [expansion, storageKey]
  )
  const preference = useSyncExternalStore(
    subscribe,
    () => expansion.read(storageKey),
    () => undefined
  )
  // Keep previously visited groups open unless the user made an explicit choice.
  const [visited, setVisited] = useState(defaultExpanded)
  if (defaultExpanded && !visited) setVisited(true)
  const expanded = preference ?? (visited || defaultExpanded)
  const toggle = () => {
    expansion.write(storageKey, !expanded)
  }
  return children(expanded, toggle)
}

export function ProjectSection({
  expansion,
  section,
  title,
  pinned,
  actions,
  children,
}: {
  expansion: Expansion
  section: string
  pinned?: boolean
  title: string
  actions?: React.ReactNode
  children: () => React.ReactNode
}) {
  const storageKey = expansion.prefix + 'section:' + section
  return (
    <WorkspaceExpansion
      expansion={expansion}
      key={storageKey}
      storageKey={storageKey}
      defaultExpanded
    >
      {(expanded, toggle) => (
        <>
          <div className="collaboration-workspace-section-heading">
            <ControlButton
              variant="unstyled"
              type="button"
              className="collaboration-workspace-section-toggle collaboration-project-section-toggle"
              aria-expanded={expanded}
              data-testid={'collaboration-section-toggle-' + section}
              onClick={toggle}
            >
              {pinned && <Pin className="collaboration-heading-pin collaboration-section-icon" aria-hidden="true" />}
              <span className="collaboration-workspace-section-title">{title}</span>
              <ChevronRight className="collaboration-section-icon" aria-hidden="true" />
            </ControlButton>
            {actions && <div className="collaboration-workspace-section-actions">{actions}</div>}
          </div>
          {expanded && children()}
        </>
      )}
    </WorkspaceExpansion>
  )
}
