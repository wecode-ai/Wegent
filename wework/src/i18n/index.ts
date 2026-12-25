import enInitiative from './locales/en/initiative.json'
import zhInitiative from './locales/zh-CN/initiative.json'
import enModelConnections from './locales/en/modelConnections.json'
import zhModelConnections from './locales/zh-CN/modelConnections.json'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import enCommon from './locales/en/common.json'
import zhCommon from './locales/zh-CN/common.json'
import enChat from './locales/en/chat.json'
import zhChat from './locales/zh-CN/chat.json'
import enLocalRuntime from './locales/en/localRuntime.json'
import zhLocalRuntime from './locales/zh-CN/localRuntime.json'
import enSites from './locales/en/sites.json'
import zhSites from './locales/zh-CN/sites.json'
import enHooks from './locales/en/hooks.json'
import zhHooks from './locales/zh-CN/hooks.json'
import enCollaborationExp from './locales/en/collaborationExp.json'
import zhCollaborationExp from './locales/zh-CN/collaborationExp.json'
import { extensionI18nResources } from '@extensions/i18n'
import { personalIssueMessages } from '@wegent/collaboration/platform'

const extensionNamespaces = Array.from(
  new Set(Object.values(extensionI18nResources).flatMap(resources => Object.keys(resources ?? {})))
)

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      en: {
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
        modelConnections: enModelConnections,
        collaborationExp: enCollaborationExp,
        ...(extensionI18nResources.en ?? {}),
      },
      'zh-CN': {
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
        modelConnections: zhModelConnections,
        collaborationExp: zhCollaborationExp,
        ...(extensionI18nResources['zh-CN'] ?? {}),
      },
    },
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    supportedLngs: ['zh-CN', 'en'],
    defaultNS: 'common',
    ns: [
      'common',
      'chat',
      'localRuntime',
      'sites',
      'hooks',
      'modelConnections',
      'initiative',
      'collaborationExp',
      ...extensionNamespaces,
    ],
    interpolation: { escapeValue: false },
  })

export default i18n
