// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

class ApiError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message)
  }
}

export function scopedClient(getCacheScope: () => string) {
  return { __esModule: true, ApiError, default: { getCacheScope } }
}
