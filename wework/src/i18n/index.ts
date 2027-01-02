import { staticLabels } from './staticLabels'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { extensionI18nResources } from '@extensions/i18n'
import { personalIssueMessages } from '@wegent/collaboration/platform'

const loadNamespace = import.meta.glob<
  () => Record<string, unknown> & { todo?: Record<string, unknown> }
>(['./locales/*/*.json', '!./locales/*/componentCatalog.json'], {
  eager: true,
  query: '?raw&namespace',
  import: 'default',
})
// i18next probes the first nonempty resource before the user's language is applied.
// Keep that probe small so it doesn't parse the entire default dictionary.
const namespaces = [
  'initiative',
  'common',
  'homeTips',
  'chat',
  'localRuntime',
  'sites',
  'hooks',
  'capabilities',
  'modelConnections',
]

// Keep cross-language lookups synchronous. Each namespace becomes a normal
// writable i18next resource on first use, including before a bundle update.
function languageResources(locale: keyof typeof personalIssueMessages) {
  const resources: Record<string, Record<string, unknown>> = { ...extensionI18nResources[locale] }
  for (const namespace of namespaces) {
    if (Object.hasOwn(resources, namespace)) continue
    Object.defineProperty(resources, namespace, {
      configurable: true,
      enumerable: true,
      get() {
        const value = loadNamespace[`./locales/${locale}/${namespace}.json`]()
        if (namespace === 'common') {
          const issues = personalIssueMessages[locale]
          const todo = { ...value.todo, ...issues.todo }
          Object.assign(value, issues, { todo })
        }
        Object.defineProperty(resources, namespace, { value, writable: true })
        return value
      },
    })
  }
  return resources
}

const extensionNamespaces = Array.from(
  new Set(Object.values(extensionI18nResources).flatMap(resources => Object.keys(resources ?? {})))
)

i18n
  .use(LanguageDetector)
  .use(staticLabels)
  .use(initReactI18next)
  .init({
    resources: {
      en: languageResources('en'),
      'zh-CN': languageResources('zh-CN'),
    },
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    supportedLngs: ['zh-CN', 'en'],
    defaultNS: 'common',
    ns: [...namespaces, ...extensionNamespaces],
    react: { bindI18nStore: 'added removed' },
    interpolation: { escapeValue: false },
  })

export default i18n
