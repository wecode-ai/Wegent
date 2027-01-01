// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

// A stable translator for hooks that use t as a dependency.
const translateKey = (key: string) => key
export const stableKeys = { useTranslation: () => ({ t: translateKey }) }

export const countKeys = {
  useTranslation: () => ({
    t: (key: string, params?: { count?: number }) =>
      params?.count === undefined ? key : key + ':' + params.count,
  }),
}

export function translatedLabels(labels: Record<string, string>) {
  return { useTranslation: () => ({ t: (key: string) => labels[key] ?? key }) }
}

export function languageKeys(language: string) {
  return { useTranslation: () => ({ t: (key: string) => key, i18n: { language } }) }
}

export function namespacedLabels(getLabels: () => Record<string, Record<string, string>>) {
  return {
    useTranslation: (namespace = 'common') => ({
      t: (key: string) => {
        const [scope, label] = key.includes(':') ? key.split(':') : [namespace, key]
        return getLabels()[scope]?.[label] ?? key
      },
    }),
  }
}
