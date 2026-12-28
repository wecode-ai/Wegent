import { randomUUID } from 'node:crypto'
import type { DownloadItem } from 'electron'
import type { BrowserDocumentContext } from './browser-document-tools.js'
import { evaluateIsolated } from './browser-script-evaluator.js'
import { prepareSubtitles, SUBTITLE_MAX_BYTES } from './browser-subtitles.js'
import { staleTab } from './browser-tab-actions.js'
import { watchDownload } from './browser-trigger-events.js'
import { workspaceExportTarget, validateWorkspaceExport } from './browser-workspace-export.js'

type DocumentTarget = Extract<ReturnType<typeof workspaceExportTarget>, { ok: true }>

function failed(code: string, message: string) {
  return { ok: false, error: { code, message, recoverable: false } }
}

function budget({ options }: BrowserDocumentContext) {
  return Math.max(100, Math.min(35000, Number(options.timeoutMs) || 30000))
}

function saved(value: unknown): value is { ok: true; path: string; bytes: number } {
  return (
    !!value &&
    typeof value === 'object' &&
    'ok' in value &&
    value.ok === true &&
    'path' in value &&
    typeof value.path === 'string'
  )
}

const contentHosts = {
  document: /^doc-[a-z0-9-]+-docs\.googleusercontent\.com$/,
  spreadsheet: /^doc-[a-z0-9-]+-sheets\.googleusercontent\.com$/,
  presentation: /^doc-[a-z0-9-]+-slides\.googleusercontent\.com$/,
}

function matchesDownloadType(
  item: Pick<DownloadItem, 'getFilename' | 'getMimeType'>,
  format: string
) {
  const mime = item.getMimeType().split(';', 1)[0].trim().toLowerCase()
  if (
    !item
      .getFilename()
      .toLowerCase()
      .endsWith('.' + format)
  )
    return false
  if (format === 'pdf')
    return ['', 'application/pdf', 'application/x-pdf', 'application/octet-stream'].includes(mime)
  return !/(?:html|xml|json)$/.test(mime)
}

export function workspaceResponseAllowed(
  item: Pick<DownloadItem, 'getURL' | 'getURLChain' | 'getMimeType' | 'getFilename'>,
  target: DocumentTarget,
  allowed: (origins: ReadonlySet<string>) => boolean
) {
  const urls = item.getURLChain()
  if (
    urls.length > 20 ||
    (urls[0] ?? item.getURL()) !== target.url ||
    !matchesDownloadType(item, target.format)
  )
    return false
  const origins = new Set<string>()
  for (const raw of [...urls, item.getURL()]) {
    const next = URL.parse(raw)
    if (!next || next.protocol !== 'https:' || next.port || next.username || next.password)
      return false
    if (next.hostname === 'docs.google.com') continue
    if (
      next.hostname !== 'docs.googleusercontent.com' &&
      !contentHosts[target.kind].test(next.hostname)
    )
      return false
    origins.add(next.origin)
  }
  return allowed(origins)
}

function allowedResources({ browser, page }: BrowserDocumentContext, urls: string[]) {
  const current = new URL(page.getURL()).origin
  const origins = new Set<string>()
  for (const raw of urls) {
    const url = URL.parse(raw)
    if (!url || url.username || url.password) return false
    if (url.protocol === 'blob:' && url.origin === current) continue
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.origin !== current) origins.add(url.origin)
  }
  return browser.profile.allowsDownloadFrom(origins)
}

export async function downloadResource(
  context: BrowserDocumentContext,
  source: string,
  timeoutMs: number,
  target?: DocumentTarget | 'pdf'
) {
  const { browser, page, label, valid, signal } = context
  if (!valid()) return staleTab()
  if (!allowedResources(context, [source]))
    return failed('site_denied', 'Open the resource directly to review its site permissions.')
  const url = browser.downloads.exportUrl(source)
  return watchDownload(
    browser,
    label,
    async () => {
      if (!valid()) return staleTab()
      page.downloadURL(url)
      return { ok: true }
    },
    timeoutMs,
    signal,
    url,
    item => {
      if (!valid()) return false
      if (target && target !== 'pdf')
        return workspaceResponseAllowed(item, { ...target, url }, origins =>
          browser.profile.allowsDownloadFrom(origins)
        )
      if (target === 'pdf' && !matchesDownloadType(item, target)) return false
      const chain = item.getURLChain()
      return chain.length <= 20 && allowedResources(context, [...chain, item.getURL()])
    }
  )
}

export async function exportDocument(context: BrowserDocumentContext) {
  const target = workspaceExportTarget(context.page.getURL(), context.options.format)
  if (!target.ok) return target
  const receipt = await downloadResource(context, target.url, budget(context), target)
  if (!saved(receipt)) return receipt
  return context.valid()
    ? { ...receipt, documentKind: target.kind, format: target.format }
    : staleTab()
}

// Once Chromium completes the download, validation no longer needs the tab's mutation lease.
export async function verifyDownloadedDocument(
  receipt: unknown,
  format: unknown,
  valid: () => boolean,
  signal: AbortSignal
) {
  if (!saved(receipt)) return receipt
  if (!valid() || signal.aborted) return staleTab()
  const verified =
    typeof format === 'string' && (await validateWorkspaceExport(receipt.path, format, signal))
  if (!valid() || signal.aborted) return staleTab()
  if (!verified) {
    return failed(
      'invalid_export_file',
      'The download did not match the requested document format. Check sign-in and export access on the page, then inspect Downloads.'
    )
  }
  return receipt
}

// An unloaded track is read only from the exact same-origin track element.
// No credentials, cross-origin redirects or unbounded response buffers.
async function loadTrack({ page, valid, signal }: BrowserDocumentContext, url: string) {
  if (!valid()) return null
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  try {
    const response = await page.session.fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      signal: deadline,
      headers: { Accept: 'text/vtt' },
    })
    const reader = response.body?.getReader()
    if (!reader) return null
    try {
      if (
        !valid() ||
        response.status !== 200 ||
        response.redirected ||
        !/^text\/vtt(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
        Number(response.headers.get('content-length')) > SUBTITLE_MAX_BYTES
      )
        return null
      const buffer = Buffer.allocUnsafe(SUBTITLE_MAX_BYTES)
      let count = 0
      while (valid() && !deadline.aborted) {
        const part = await reader.read()
        if (part.done)
          return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count))
        if (count + part.value.byteLength > SUBTITLE_MAX_BYTES) return null
        buffer.set(part.value, count)
        count += part.value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  } catch {
    return null
  }
  return null
}

async function saveCaptions(context: BrowserDocumentContext, text: string, fileName: string) {
  const { browser, label, valid, page, signal } = context
  // The blob belongs only to the selected document. Use a detached link to preserve
  // Chromium's filename and save dialog handling without invoking site click handlers.
  const create = `(() => {
    const url = URL.createObjectURL(new Blob([${JSON.stringify(text)}], {type:'text/plain;charset=utf-8'}))
    setTimeout(() => URL.revokeObjectURL(url), 45000)
    return url
  })()`
  const url = await evaluateIsolated<string>(page, create, valid, signal)
  if (!url || !valid() || !url.startsWith('blob:' + new URL(page.getURL()).origin + '/'))
    return staleTab()
  const issued = browser.downloads.exportUrl(url)
  const click = `(() => {
    const a = document.createElement('a')
    a.href = ${JSON.stringify(issued)}
    a.download = ${JSON.stringify(fileName)}
    a.click()
    return true
  })()`
  try {
    return await watchDownload(
      browser,
      label,
      async () => {
        if (!valid() || !(await evaluateIsolated<boolean>(page, click, valid, signal)))
          return staleTab()
        return { ok: true }
      },
      budget(context),
      signal,
      issued,
      item => valid() && item.getURL() === issued
    )
  } finally {
    if (valid())
      await evaluateIsolated(
        page,
        `URL.revokeObjectURL(${JSON.stringify(url)})`,
        valid,
        signal
      ).catch(() => undefined)
  }
}

export async function exportSubtitles(context: BrowserDocumentContext) {
  const { page, valid, options, run } = context
  const result = await prepareSubtitles(options, run, page.getURL(), url => loadTrack(context, url))
  if (!valid()) return staleTab()
  if (!result.ok) return result
  const { language, format, text, cueCount, estimatedEndTimes } = result
  const fileName = `subtitles-${randomUUID().slice(0, 8)}.${language}.${format}`
  const receipt = await saveCaptions(context, text, fileName)
  if (!saved(receipt)) return receipt
  if (!valid()) return staleTab()
  if (receipt.bytes !== Buffer.byteLength(text))
    return failed(
      'invalid_export_file',
      'The saved captions did not match the expected size. Check Downloads.'
    )
  return { ...receipt, language, format, cueCount, estimatedEndTimes }
}
