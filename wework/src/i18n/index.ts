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
import enCommon from './locales/en/common.json'
import zhCommon from './locales/zh-CN/common.json'
import enChat from './locales/en/chat.json'
import zhChat from './locales/zh-CN/chat.json'
import enLocalRuntime from './locales/en/localRuntime.json'
import zhLocalRuntime from './locales/zh-CN/localRuntime.json'
import enSites from './locales/en/sites.json'
import zhSites from './locales/zh-CN/sites.json'
import enCapabilities from './locales/en/capabilities.json'
import zhCapabilities from './locales/zh-CN/capabilities.json'
import enHooks from './locales/en/hooks.json'
import zhHooks from './locales/zh-CN/hooks.json'
import { extensionI18nResources } from '@extensions/i18n'
import { personalIssueMessages } from '@wegent/collaboration/platform'

const extensionNamespaces = Array.from(
  new Set(Object.values(extensionI18nResources).flatMap(resources => Object.keys(resources ?? {})))
)

i18n
  .use(LanguageDetector)
  .use(staticLabels)
  .use(initReactI18next)
  .init({
    resources: {
      en: {
        homeTips: enHomeTips,
        initiative: enInitiative,
        chat: enChat,
        common: {
          ...enCommon,
          ...personalIssueMessages.en,
          todo: { ...enCommon.todo, ...personalIssueMessages.en.todo },
        },
        localRuntime: enLocalRuntime,
        sites: enSites,
        hooks: enHooks,
        capabilities: enCapabilities,
        modelConnections: enModelConnections,
        ...(extensionI18nResources.en ?? {}),
      },
      'zh-CN': {
        homeTips: zhHomeTips,
        initiative: zhInitiative,
        chat: zhChat,
        common: {
          ...zhCommon,
          ...personalIssueMessages['zh-CN'],
          todo: { ...zhCommon.todo, ...personalIssueMessages['zh-CN'].todo },
        },
        localRuntime: zhLocalRuntime,
        sites: zhSites,
        hooks: zhHooks,
        capabilities: zhCapabilities,
        modelConnections: zhModelConnections,
        ...(extensionI18nResources['zh-CN'] ?? {}),
      },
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
      'capabilities',
      'modelConnections',
      'initiative',
      ...extensionNamespaces,
    ],
    react: { bindI18nStore: 'added removed' },
    interpolation: { escapeValue: false },
  })

export default i18n
