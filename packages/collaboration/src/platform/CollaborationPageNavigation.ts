import { createContext, useContext, type KeyboardEvent, type MouseEvent } from 'react'
import type { ActionMenuItem } from '../controls/ActionMenu'
import type { CollaborationPlatformLocation } from './types'

export type CollaborationPage = Partial<
  Pick<
    CollaborationPlatformLocation,
    'rootView' | 'workspaceId' | 'workspaceView' | 'projectId' | 'issueId' | 'collaborationDomain'
  >
>

// A host with independent pages may handle the activation before the current
// view changes selection, runs its leave guards or closes its navigation.
export type OpenCollaborationPage = (
  event: MouseEvent | KeyboardEvent,
  destination: () => CollaborationPage & { title: string },
  extraItems?: ActionMenuItem[],
  menuTestId?: string
) => boolean

export const CollaborationPageNavigation = createContext<OpenCollaborationPage | null>(null)

export function useCollaborationLink() {
  const openPage = useContext(CollaborationPageNavigation)
  return function link<T extends CollaborationPage>(
    destination: () => T,
    title: string,
    navigate: (location: T) => void,
    extraItems?: ActionMenuItem[],
    menuTestId?: string
  ) {
    return {
      onClick(event: MouseEvent) {
        const location = destination()
        if (!openPage?.(event, () => ({ ...location, title }))) navigate(location)
      },
      onContextMenu: openPage
        ? (event: MouseEvent) =>
            openPage(event, () => ({ ...destination(), title }), extraItems, menuTestId)
        : undefined,
    }
  }
}
