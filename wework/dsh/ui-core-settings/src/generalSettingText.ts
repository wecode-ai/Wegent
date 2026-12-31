import type en from '@/i18n/locales/en/common.json'
import type zhCN from '@/i18n/locales/zh-CN/common.json'

type SharedKey = keyof typeof en.workbench & keyof typeof zhCN.workbench
type PairedKey<K> = K extends `general_settings_${string}`
  ? `${K}_description` extends SharedKey
    ? K
    : never
  : never

export function generalSettingText(t: (key: string) => string, key: PairedKey<SharedKey>) {
  return {
    label: t(`workbench.${key}`),
    description: t(`workbench.${key}_description`),
  }
}
