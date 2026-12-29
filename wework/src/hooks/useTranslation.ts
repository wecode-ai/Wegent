import { useTranslation as useI18nTranslation } from 'react-i18next'

// react-i18next keys its subscription by the options object, even for default options.
const defaultOptions = {}

export const useTranslation: typeof useI18nTranslation = (ns, options = defaultOptions) =>
  useI18nTranslation(ns, options)
