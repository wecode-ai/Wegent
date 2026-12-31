import { useContext, useMemo, useSyncExternalStore } from 'react'
import { getI18n, I18nContext, type useTranslation as useReactTranslation } from 'react-i18next'
import type { i18n } from 'i18next'
import { translationStore } from '../i18n/staticLabels'

type Translation = ReturnType<typeof useReactTranslation>

function fixedTranslation(instance: i18n, namespace: string, prefix?: string): Translation {
  const fixed = instance.getFixedT(instance.language, namespace, prefix)
  const labels = new Map<string, string>()
  const defaults = new Map<string, { fallback: string | undefined; text: string }>()
  const translate = (...args: Parameters<typeof fixed>) => {
    const [key, fallback, options] = args
    if (
      typeof key !== 'string' ||
      (fallback !== undefined && typeof fallback !== 'string') ||
      options !== undefined
    )
      return fixed(...args)
    const cached = fallback === undefined ? labels.get(key) : undefined
    if (cached !== undefined) return cached
    const hit = defaults.get(key)
    if (hit && hit.fallback === fallback) return hit.text
    const text = fixed(...args)
    if (typeof text !== 'string') return text
    if (fallback === undefined && labels.size < 512) labels.set(key, text)
    else {
      // Keep accepting active labels after a long session fills the shared cache.
      defaults.set(key, { fallback, text })
      if (defaults.size > 512) defaults.delete(defaults.keys().next().value!)
    }
    return text
  }
  const t = Object.assign(translate, fixed)
  const ready = instance.isInitialized && instance.hasLoadedNamespace(namespace)
  return Object.assign([t, instance, ready] as Translation, { t, i18n: instance, ready })
}

// This binding is for the desktop's synchronously bundled resources.
export function useTranslation<const Ns extends string | readonly string[]>(
  namespace?: Ns,
  options?: { i18n?: i18n; keyPrefix?: string }
): Translation {
  const context: { i18n: i18n; defaultNS?: string | readonly string[] } = useContext(I18nContext)
  const instance = options?.i18n ?? context?.i18n ?? getI18n()
  const store = translationStore(instance)
  const translations = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const names = namespace ?? context?.defaultNS ?? instance.options.defaultNS
  const name = (typeof names === 'string' ? names : names && names[0]) || 'common'
  const prefix = options?.keyPrefix
  return useMemo(() => {
    if (prefix) return fixedTranslation(instance, name, prefix)
    const cached = translations.get(name)
    if (cached) return cached
    const result = fixedTranslation(instance, name)
    if (translations.size < 16) translations.set(name, result)
    return result
  }, [translations, instance, name, prefix])
}
