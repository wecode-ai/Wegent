// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

export const WEWORK_EMBEDDED_PARAM = 'wework_embed'
export const DESKTOP_SIDEBAR_DEFAULT_WIDTH = 300
export const DESKTOP_SIDEBAR_MIN_WIDTH = 240
export const DESKTOP_SIDEBAR_MAX_WIDTH = 520
export const DESKTOP_SIDEBAR_COLLAPSE_WIDTH = 168
export const DESKTOP_MAIN_MIN_WIDTH = 768 - DESKTOP_SIDEBAR_MIN_WIDTH

export function desktopSidebarMaxWidth(viewportWidth: number): number {
  return Math.min(
    DESKTOP_SIDEBAR_MAX_WIDTH,
    Math.max(DESKTOP_SIDEBAR_MIN_WIDTH, viewportWidth - DESKTOP_MAIN_MIN_WIDTH)
  )
}
