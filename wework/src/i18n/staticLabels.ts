import type { i18n, ThirdPartyModule } from 'i18next'

type Labels = Map<string, string>

// React-i18next wraps the instance per hook but preserves its options object.
const instances = new WeakMap<i18n['options'], Map<string, Labels>>()

export const staticLabels: ThirdPartyModule = {
  type: '3rdParty',
  init(instance) {
    const namespaces = new Map<string, Labels>()
    instances.set(instance.options, namespaces)
    // Invalidate before React subscribers obtain the next fixed translator.
    const reset = () => namespaces.clear()
    instance.on('languageChanged', reset)
    instance.store.on('added', reset)
    instance.store.on('removed', reset)
  },
}

export function sharedLabelsFor(instance: i18n, namespace: string): Labels | undefined {
  const namespaces = instances.get(instance.options)
  if (!namespaces) return undefined
  const cached = namespaces.get(namespace)
  if (cached) return cached
  if (namespaces.size >= 16) return undefined
  const labels: Labels = new Map()
  namespaces.set(namespace, labels)
  return labels
}
