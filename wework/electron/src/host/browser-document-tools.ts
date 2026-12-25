import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { siteOrigin } from '../shared/browser-profile.js'
import { downloadResource, exportDocument, exportSubtitles } from './browser-document-exports.js'
import { BrowserWebTools } from './browser-web-tools.js'
import { evaluateIsolated } from './browser-script-evaluator.js'
import { BrowserPrivateClipboard } from './browser-private-clipboard.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'
import { publicPageUrl, tabDocumentId } from './browser-tab-directory.js'
import { staleTab, type TabRequest } from './browser-tab-actions.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'

type Input = Record<string, unknown>
type Asset = { type: string; url: string; title: string }
type Inventory<T> = { documentId: string; items: Map<string, T> }
type Run = (options: Input) => Promise<Record<string, unknown> | null>
type Guard = () => boolean
export interface BrowserDocumentContext {
  browser: EmbeddedBrowserManager
  page: WebContents
  label: string
  documentId: string
  options: Input
  run: Run
  valid: Guard
  signal: AbortSignal
}

function fail(code: string, message: string) {
  return { ok: false, error: { code, message, recoverable: false } }
}
function scoped<T>(inventory: Inventory<T> | undefined, id: unknown, documentId: string) {
  return inventory?.documentId === documentId && typeof id === 'string'
    ? inventory.items.get(id)
    : undefined
}

export class BrowserDocumentTools {
  private readonly assets = new WeakMap<WebContents, Inventory<Asset>>()
  private readonly tools = new BrowserWebTools()
  private readonly clipboard = new BrowserPrivateClipboard()

  dispose() {
    this.clipboard.dispose()
  }

  assetSummary(browser: EmbeddedBrowserManager, label: string, request: TabRequest) {
    const ids = request.options?.assetIds,
      documentId = request.documentId
    if (!documentId || !Array.isArray(ids) || ids.length > 16 || !browser.has(label)) return []
    const inventory = this.assets.get(browser.webContents(label))
    return ids.flatMap(id => {
      const asset = scoped(inventory, id, documentId)
      if (!asset) return []
      const url = new URL(asset.url)
      return [(url.host + url.pathname).slice(0, 160)]
    })
  }

  async dispatch(
    browser: EmbeddedBrowserManager,
    label: string,
    request: TabRequest,
    signal: AbortSignal,
    access: Guard
  ) {
    const page = browser.webContents(label)
    const entry = browser.tabs.byGuest(page.id)
    if (!entry) return staleTab()
    const documentId = tabDocumentId(entry.tab)
    const options = request.options ?? {}
    const action = request.action
    const expectedUrl = page.getURL()
    const valid = () =>
      !signal.aborted &&
      !page.isDestroyed() &&
      access() &&
      !browser.isAgentControlPaused(label) &&
      tabDocumentId(entry.tab) === documentId &&
      browser.tabs.byGuest(page.id) === entry &&
      page.getURL() === expectedUrl
    if (!valid() || !siteOrigin(expectedUrl)) return staleTab()
    if (
      action !== 'assets' &&
      (request.tabId !== entry.tab.nativeLabel || request.documentId !== documentId)
    )
      return staleTab()
    const run: Run = async data => {
      const template = await loadBrowserRuntimeScript('embedded_browser_resources.js')
      if (!valid()) return null
      const code = template.replace('__WEWORK_RESOURCE_INPUT__', () =>
        JSON.stringify({ action, options: data, expectedUrl })
      )
      return evaluateIsolated<Input>(page, code, valid, signal)
    }
    const context = { browser, page, label, documentId, options, run, valid, signal }
    switch (action) {
      case 'assets':
        return this.listAssets(context)
      case 'saveAssets':
      case 'export':
        return this.download(context, action === 'export')
      case 'exportDocument':
        return exportDocument(context)
      case 'exportSubtitles':
        return exportSubtitles(context)
      case 'webTools':
      case 'callWebTool':
        return this.tools.dispatch(context, action === 'callWebTool')
      case 'clipboard':
        if (!request.browserSessionId) return fail('missing_session', 'Browser session required.')
        return this.transfer(JSON.stringify([entry.owner, request.browserSessionId]), context)
      default:
        throw new Error('Unknown browser document operation')
    }
  }

  private async transfer(key: string, { options, run }: BrowserDocumentContext) {
    const operation = options.operation
    const base = { ok: true, kind: 'browser.clipboard', operation }
    if (operation === 'clear') {
      this.clipboard.clear(key)
      return base
    }
    if (operation === 'read') return { ...base, data: this.clipboard.get(key) ?? null }
    if (operation === 'write') return { ...base, formats: this.clipboard.put(key, options) }
    if (operation !== 'copy' && operation !== 'paste')
      return fail('clipboard_operation', 'Unknown clipboard operation.')
    const content = operation === 'paste' ? this.clipboard.get(key) : undefined
    if (operation === 'paste' && !content)
      return fail('empty_clipboard', 'The private clipboard is empty or expired.')
    const value = await run({ operation, ...content })
    if (!value) return staleTab()
    if (value.error || value.ok === false)
      return fail(
        String(value.error ?? 'paste_failed'),
        'The page could not copy or paste this selection.'
      )
    if (operation === 'copy') return { ...base, formats: this.clipboard.put(key, value) }
    return { ...base, ...value }
  }

  private async listAssets({ options, run, page, documentId }: BrowserDocumentContext) {
    const result = await run({
      assetTypes: options.assetTypes,
      contains: options.contains,
      limit: options.limit,
    })
    if (!result || !Array.isArray(result.items)) return staleTab()
    const items = new Map<string, Asset>()
    const assets = result.items.map((asset: Asset) => {
      const id = randomUUID()
      items.set(id, asset)
      return { id, type: asset.type, title: asset.title, url: publicPageUrl(asset.url) }
    })
    this.assets.set(page, { documentId, items })
    return { ok: true, kind: 'browser.assets', tabId: documentId.split('@')[0], documentId, assets }
  }

  private async download(context: BrowserDocumentContext, pdf: boolean) {
    const { page, documentId, options, run, valid } = context
    let ids = options.assetIds
    let current: Asset | undefined
    if (pdf) {
      const result = await run({ limit: 1 })
      if (!result) return staleTab()
      if (result.pdf !== true) return fail('pdf_required', 'Open the PDF itself before exporting.')
      current = { type: 'pdf', title: page.getTitle(), url: page.getURL() }
      ids = ['current']
    }
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 16 ||
      !ids.every(id => typeof id === 'string') ||
      new Set(ids).size !== ids.length
    )
      return fail(
        'invalid_asset_ids',
        'Select between 1 and 16 distinct assets from this document.'
      )
    const deadline =
      performance.now() + Math.max(500, Math.min(35000, Number(options.timeoutMs) || 30000))
    const results = []
    for (const id of ids) {
      const asset = current ?? scoped(this.assets.get(page), id, documentId)
      const remaining = Math.ceil(deadline - performance.now())
      if (!asset || !valid() || remaining <= 0) {
        results.push({
          id,
          ...fail(
            !asset ? 'unknown_asset' : remaining <= 0 ? 'download_timeout' : 'stale_tab',
            'The selected resource is no longer available for this action.'
          ),
        })
        continue
      }
      try {
        const item = await downloadResource(
          context,
          asset.url,
          remaining,
          asset.type === 'pdf' ? 'pdf' : undefined
        )
        results.push({ id, ...(item as Input) })
      } catch {
        results.push({ id, ...fail('download_failed', 'This resource could not be saved.') })
      }
    }
    if (pdf) return results[0]
    const count = results.filter(item => 'ok' in item && item.ok === true).length
    return {
      ok: count > 0,
      kind: 'browser.savedAssets',
      saved: count,
      failed: ids.length - count,
      results,
    }
  }
}
