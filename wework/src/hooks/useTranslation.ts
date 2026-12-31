import { sharedLabelsFor } from '../i18n/staticLabels'
import { useMemo } from 'react'
import { useTranslation as useReactTranslation } from 'react-i18next'

type Translation = ReturnType<typeof useReactTranslation>

function withStaticLabels(result: Translation, namespace?: string): Translation {
  if (!result.ready || !result.i18n.options.react?.bindI18nStore) return result
  // A namespace change can render with the previous fixed translator.
  const fixed = result.t as { ns?: unknown; keyPrefix?: unknown; lng?: unknown }
  const shared =
    namespace && fixed.ns === namespace && !fixed.keyPrefix && fixed.lng === result.i18n.language
      ? sharedLabelsFor(result.i18n, namespace)
      : undefined
  let local: Map<string, { fallback: string | undefined; text: string }> | undefined
  const translate = (...args: Parameters<typeof result.t>) => {
    const [key, fallback, options] = args
    if (
      typeof key !== 'string' ||
      (fallback !== undefined && typeof fallback !== 'string') ||
      options !== undefined
    )
      return result.t(...args)
    const cached = fallback === undefined ? shared?.get(key) : undefined
    if (cached !== undefined) return cached
    const hit = local?.get(key)
    if (hit && hit.fallback === fallback) return hit.text
    const text = result.t(...args)
    if (typeof text !== 'string') return text
    // Caller defaults and overflow stay local to the fixed translator.
    if (fallback === undefined && shared && shared.size < 512) shared.set(key, text)
    else {
      local ??= new Map()
      if (local.size < 64) local.set(key, { fallback, text })
    }
    return text
  }
  const t = Object.assign(translate, result.t)
  const { i18n, ready } = result
  return Object.assign([t, i18n, ready] as [typeof t, typeof i18n, boolean], { t, i18n, ready })
}

const defaultOptions = {}

export const useTranslation: typeof useReactTranslation = (namespace, options) => {
  const result = useReactTranslation(namespace, options ?? defaultOptions)
  const scope = !options && typeof namespace === 'string' ? namespace : undefined
  return useMemo(() => withStaticLabels(result, scope), [result, scope])
}
