import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import type { BrowserImportItem } from './browserProfile'
export type ImportKind = 'bookmarks' | 'history'
export type ImportRequest = {
  files: File[]
  kinds: ImportKind[]
  source: 'chrome' | 'atlas' | 'other'
}
type Result = { rows: BrowserImportItem[]; skipped: number; invalidFiles: number; limited: boolean }
export type ImportResults = Record<ImportKind, Result>
const MAX_ROWS = 5000

function append(result: Result, item: BrowserImportItem) {
  if (result.rows.length >= MAX_ROWS) {
    result.limited = true
    return
  }
  if (item.url.length > 8192 || !/^https?:\/\//i.test(item.url)) {
    result.skipped++
    return
  }
  const url = URL.parse(item.url)
  if (!url || url.username || url.password) {
    result.skipped++
    return
  }
  result.rows.push(item)
}

type HtmlNode = DefaultTreeAdapterTypes.Node
function textContent(node: HtmlNode) {
  let value = ''
  const pending = [node]
  while (pending.length && value.length < 512) {
    const next = pending.pop()!
    if (next.nodeName === '#text' && 'value' in next) value += next.value
    else if ('childNodes' in next)
      for (let i = next.childNodes.length - 1; i >= 0; i--) pending.push(next.childNodes[i])
  }
  return value.trim().slice(0, 512)
}

function bookmarksFromHtml(html: string, result: Result) {
  // Never create live document nodes from a browser export, including favicons.
  const pending: Array<{ node: HtmlNode; folder: string }> = [{ node: parse(html), folder: '' }]
  let heading = ''
  while (pending.length && !result.limited) {
    const { node, folder } = pending.pop()!
    if (!('childNodes' in node)) continue
    if (node.nodeName === 'h3') heading = textContent(node)
    if (node.nodeName === 'a' && 'attrs' in node) {
      const url = node.attrs.find(attr => attr.name === 'href')?.value
      if (url) append(result, { url, title: textContent(node), folder })
      continue
    }
    const path =
      node.nodeName === 'dl' && heading
        ? [folder, heading].filter(Boolean).join(' / ').slice(0, 256)
        : folder
    if (node.nodeName === 'dl') heading = ''
    if (['script', 'style', 'template'].includes(node.nodeName)) continue
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      pending.push({ node: node.childNodes[i], folder: path })
  }
}

function jsonItems(
  data: unknown,
  kind: ImportKind,
  source: ImportRequest['source'],
  result: Result
) {
  if (!data || typeof data !== 'object') throw new Error('Invalid export')
  const record = data as Record<string, unknown>
  const entries = Array.isArray(data)
    ? data
    : kind === 'history'
      ? (record.history ?? record['Browser History'] ?? record.visits)
      : (record.bookmarks ??
        (record.roots && typeof record.roots === 'object'
          ? Object.values(record.roots)
          : record.children))
  if (!Array.isArray(entries)) return
  function visit(items: unknown[], folder: string, depth: number) {
    if (depth > 32) {
      result.skipped += items.length
      return
    }
    for (const raw of items) {
      if (result.limited) break
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const name =
        typeof item.name === 'string' ? item.name : typeof item.title === 'string' ? item.title : ''
      if (kind === 'bookmarks' && Array.isArray(item.children)) {
        visit(item.children, [folder, name].filter(Boolean).join(' / ').slice(0, 256), depth + 1)
        continue
      }
      if (typeof item.url !== 'string') continue
      const time =
        item.time_usec != null
          ? Math.trunc(Number(item.time_usec) / 1000)
          : item.last_visit_time != null && source !== 'other'
            ? Math.trunc(Number(item.last_visit_time) / 1000) - 11644473600000
            : Number(item.visitTimeMs ?? item.lastVisitTime)
      if (kind === 'history' && !Number.isSafeInteger(time)) continue
      if (kind === 'bookmarks' && (Number.isSafeInteger(time) || item.type === 'visit')) continue
      append(result, {
        url: item.url,
        title: name.slice(0, 512),
        ...(kind === 'history'
          ? { visitTimeMs: time }
          : { folder: typeof item.folder === 'string' ? item.folder.slice(0, 256) : folder }),
      })
    }
  }
  visit(entries, '', 0)
}

function empty(): Result {
  return { rows: [], skipped: 0, invalidFiles: 0, limited: false }
}

export async function parseImports({ files, kinds, source }: ImportRequest) {
  const results: ImportResults = { bookmarks: empty(), history: empty() }
  for (const file of files) {
    for (const kind of kinds)
      if (results[kind].rows.length === MAX_ROWS) results[kind].limited = true
    const active = kinds.filter(kind => !results[kind].limited)
    if (!active.length) break
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('Oversize export')
      const text = await file.text()
      if (text.trimStart().startsWith('<')) {
        if (active.includes('bookmarks')) bookmarksFromHtml(text, results.bookmarks)
      } else {
        const data: unknown = JSON.parse(text)
        for (const kind of active) jsonItems(data, kind, source, results[kind])
      }
    } catch {
      for (const kind of active) results[kind].invalidFiles++
    }
  }
  return results
}
