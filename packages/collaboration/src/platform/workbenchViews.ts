// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  collaborationAppProjectViewCatalog,
  resolveCollaborationAppProjectView,
} from '../collaborationAppProjectViews'
import { collaborationMessages, type CollaborationLocale } from '../i18n'
import { milestoneMessages } from '../milestones/messages'
import type { CollaborationProject } from '../types'

export function workbenchNativeViews(
  project: CollaborationProject,
  locale: CollaborationLocale,
  hasMilestones: boolean,
) {
  const catalog = collaborationAppProjectViewCatalog(
    collaborationMessages[locale],
    milestoneMessages[locale].title,
    hasMilestones && ['local', 'backend'].includes(project.task_provider),
  )
  return resolveCollaborationAppProjectView(project, 'board', catalog).options.filter(
    option => option.id !== 'manage',
  )
}
