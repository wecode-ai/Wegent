import type { i18n, ThirdPartyModule } from 'i18next'
import type { useTranslation } from 'react-i18next'

type Translation = ReturnType<typeof useTranslation>

// Desktop bundles all namespaces synchronously. Share one revision and one
// fixed translator per namespace instead of cloning the instance for each label.
function createStore(instance: i18n) {
  const listeners = new Set<() => void>()
  let translations = new Map<string, Translation>()
  const invalidate = () => {
    translations = new Map()
    listeners.forEach(notify => notify())
  }
  instance.on('languageChanged', invalidate)
  instance.store.on('added', invalidate)
  instance.store.on('removed', invalidate)
  return {
    getSnapshot: () => translations,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
}

const stores = new WeakMap<i18n, ReturnType<typeof createStore>>()

export function translationStore(instance: i18n) {
  let store = stores.get(instance)
  if (!store) {
    store = createStore(instance)
    stores.set(instance, store)
  }
  return store
}

export const staticLabels: ThirdPartyModule = {
  type: '3rdParty',
  init: translationStore,
}
