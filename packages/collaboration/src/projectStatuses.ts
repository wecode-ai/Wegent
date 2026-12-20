// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationProject, CollaborationStatus } from './types'

// Keep the device runtime independent of the application translator and React.
export const defaultStatuses = [
  { id: 'inbox', label: 'statusInbox', color: 'gray' },
  { id: 'pending', label: 'statusPending', color: 'blue' },
  { id: 'in_progress', label: 'statusInProgress', color: 'orange' },
  { id: 'in_review', label: 'statusInReview', color: 'purple' },
  { id: 'completed', label: 'statusCompleted', color: 'green' },
] as const satisfies ReadonlyArray<Pick<CollaborationStatus, 'id' | 'color'> & { label: string }>

export function configuredStatuses(project: CollaborationProject) {
  const values = project.board_config?.statuses
  return values?.length ? values : undefined
}

export function projectStatusIds(project: CollaborationProject) {
  return (configuredStatuses(project) ?? defaultStatuses).map(status => status.id)
}
