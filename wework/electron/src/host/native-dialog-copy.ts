import { app } from 'electron'
import { readFile } from 'node:fs/promises'

export async function readNativeDialogCopy(
  language = app.getLocale()
): Promise<Record<string, string>> {
  const locale = language.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
  const payload: unknown = JSON.parse(
    await readFile(new URL(`../locales/${locale}.json`, import.meta.url), 'utf8')
  )
  // The declared return type is a promise of a string map, so a bundle that
  // parses to anything else — `null`, an array, a bare scalar — has to fail
  // here. Returning it as-is hands callers a value they will dereference and
  // die on, usually inside the error path they rely on to report the failure.
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`The ${locale} native dialog copy is not an object`)
  }
  return payload as Record<string, string>
}
