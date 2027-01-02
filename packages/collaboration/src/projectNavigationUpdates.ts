// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext } from 'react'
import type { CollaborationProject } from './types'

type ProjectChange = (project: CollaborationProject) => void

// A host can embed the shared board in a custom workbench. Keep the directory
// that seeds future boards current independently of its local session callback.
interface NavigationUpdates {
  registerProject: ProjectChange
  rememberProject: ProjectChange
  projectUnavailable(projectId: string, message: string): void
}

export const ProjectNavigationUpdates = createContext<NavigationUpdates | undefined>(undefined)

export function useProjectNavigationUpdates(onChange?: ProjectChange) {
  const updateNavigation = useContext(ProjectNavigationUpdates)
  const onProjectChange = useCallback(
    (project: CollaborationProject) => {
      if (onChange) {
        updateNavigation?.rememberProject(project)
        onChange(project)
      } else {
        updateNavigation?.registerProject(project)
      }
    },
    [updateNavigation, onChange]
  )
  return { onProjectChange, onProjectUnavailable: updateNavigation?.projectUnavailable }
}
