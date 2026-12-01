import { app } from 'electron'
import { readFile } from 'node:fs/promises'

export async function readNativeDialogCopy(
  language = app.getLocale()
): Promise<Record<string, string>> {
  const locale = language.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
  return JSON.parse(
    await readFile(new URL(`../locales/${locale}.json`, import.meta.url), 'utf8')
  ) as Record<string, string>
}
