// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { TemplateGroup } from './types'

export function templateRoles(group: TemplateGroup) {
  const leader = group.roles.find(role => role.key === group.leaderRole)!
  return [leader, ...group.roles.filter(role => role !== leader)]
}
