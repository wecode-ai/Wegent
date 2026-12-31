import type { PageTarget } from '../workspace-tabs/useOpenSidebarPage'
import { parseWeworkScheme } from './scheme'

export const WEWORK_OPEN_SCHEME_EVENT = 'wework-open-scheme'

type OpenOptions = { title: string; target: PageTarget }
export type SchemeRequest = string | ({ url: string } & OpenOptions)

export function openWeworkScheme(url: string, options?: OpenOptions): boolean {
  if (!parseWeworkScheme(url)) return false
  const detail: SchemeRequest = options ? { url, ...options } : url
  window.dispatchEvent(new CustomEvent(WEWORK_OPEN_SCHEME_EVENT, { detail }))
  return true
}
