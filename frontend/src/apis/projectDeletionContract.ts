// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export const MAX_TASKS_PER_DELETION = 10_000

export function isDeletionTaskIdList(value: unknown, limit: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every(
      id =>
        typeof id === 'string' &&
        /^[1-9]\d{0,18}$/.test(id) &&
        (id.length < 19 || id <= '9223372036854775807')
    )
  )
}
