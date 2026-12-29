// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

// Opt in with jest.mock('@/hooks/useTranslation') when assertions use translation keys.
export function useTranslation() {
  return { t: (key: string) => key }
}
