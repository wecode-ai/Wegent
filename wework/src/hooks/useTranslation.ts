import { useMemo } from 'react'
import { useTranslation as useReactTranslation } from 'react-i18next'

type Translation = ReturnType<typeof useReactTranslation>

// Each fixed translator owns its labels, so language and namespace changes
// replace the cache along with the translator. Never retain interpolation data.
function withStaticLabels(result: Translation): Translation {
  if (!result.ready || !result.i18n.options.react?.bindI18nStore) return result
  const labels = new Map<string, { fallback: string | undefined; text: string }>()
  const translate = (...args: Parameters<typeof result.t>) => {
    const [key, fallback, options] = args
    if (
      typeof key !== 'string' ||
      (fallback !== undefined && typeof fallback !== 'string') ||
      options !== undefined
    )
      return result.t(...args)
    const hit = labels.get(key)
    if (hit && hit.fallback === fallback) return hit.text
    const text = result.t(...args)
    if (typeof text === 'string' && labels.size < 64) labels.set(key, { fallback, text })
    return text
  }
  const t = Object.assign(translate, result.t)
  const { i18n, ready } = result
  return Object.assign([t, i18n, ready] as [typeof t, typeof i18n, boolean], { t, i18n, ready })
}

const defaultOptions = {}

export const useTranslation: typeof useReactTranslation = (namespace, options) => {
  const result = useReactTranslation(namespace, options ?? defaultOptions)
  return useMemo(() => withStaticLabels(result), [result])
}
