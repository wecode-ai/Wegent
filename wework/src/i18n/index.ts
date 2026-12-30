import { staticLabels } from './staticLabels'
import enInitiative from './locales/en/initiative.json'
import zhInitiative from './locales/zh-CN/initiative.json'
import enModelConnections from './locales/en/modelConnections.json'
import zhModelConnections from './locales/zh-CN/modelConnections.json'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import enHomeTips from './locales/en/homeTips.json'
import zhHomeTips from './locales/zh-CN/homeTips.json'
import enCommon from './locales/en/common.json?raw'
import zhCommon from './locales/zh-CN/common.json?raw'
import enChat from './locales/en/chat.json'
import zhChat from './locales/zh-CN/chat.json'
import enLocalRuntime from './locales/en/localRuntime.json'
import zhLocalRuntime from './locales/zh-CN/localRuntime.json'
import enSites from './locales/en/sites.json'
import zhSites from './locales/zh-CN/sites.json'
import enHooks from './locales/en/hooks.json'
import zhHooks from './locales/zh-CN/hooks.json'
import { extensionI18nResources } from '@extensions/i18n'
import { personalIssueMessages } from '@wegent/collaboration/platform'

// Keep synchronous cross-language lookups without constructing both large
// dictionaries on startup. Restore a writable namespace for i18next updates.
function languageResources(
  locale: keyof typeof personalIssueMessages,
  source: string,
  namespaces: Record<string, Record<string, unknown>>
) {
  return {
    ...namespaces,
    get common() {
      const common: { todo: Record<string, unknown> } = JSON.parse(source)
      const issues = personalIssueMessages[locale]
      const todo = { ...common.todo, ...issues.todo }
      const value = Object.assign(common, issues, { todo })
      Object.defineProperty(this, 'common', { value, writable: true })
      return value
    },
    ...extensionI18nResources[locale],
  }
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
      en: languageResources('en', enCommon, {
        homeTips: enHomeTips,
        initiative: enInitiative,
        chat: enChat,
        localRuntime: enLocalRuntime,
        sites: enSites,
        hooks: enHooks,
        modelConnections: enModelConnections,
      }),
      'zh-CN': languageResources('zh-CN', zhCommon, {
        homeTips: zhHomeTips,
        initiative: zhInitiative,
        chat: zhChat,
        localRuntime: zhLocalRuntime,
        sites: zhSites,
        hooks: zhHooks,
        modelConnections: zhModelConnections,
      }),
    },
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    supportedLngs: ['zh-CN', 'en'],
    defaultNS: 'common',
    ns: [
      'common',
      'homeTips',
      'chat',
      'localRuntime',
      'sites',
      'hooks',
      'modelConnections',
      'initiative',
      ...extensionNamespaces,
    ],
    react: { bindI18nStore: 'added removed' },
    interpolation: { escapeValue: false },
  })

export default i18n
