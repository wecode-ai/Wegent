import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { WebContents } from 'electron'
import { siteAccessOrigin } from '../shared/browser-profile.js'
import type { DownloadCheck, DownloadResult } from './browser-downloads.js'
import { withDebuggerSession } from './debugger-session.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import { publicPageUrl, tabDocumentId } from './browser-tab-directory.js'
import {
  browserCommand,
  cleanupBrowserCommand,
  noteNativeDialogOpening,
  watchNativeDialog,
} from './browser-debugger-command.js'
import { withTimeout } from './browser-operation-timeout.js'

type Trigger = (budgetMs: number, onDispatched?: () => void) => Promise<unknown>
type Observed = Record<string, unknown>
type Chooser = { selector: string; backendNodeId: number; documentId: string; multiple: boolean }

const choosers = new WeakMap<WebContents, Chooser>()
const watching = new WeakSet<WebContents>()

export function currentChooser(page: WebContents, selector: string | null, documentId: string) {
  if (!selector?.startsWith('wework-chooser:')) return null
  const chosen = choosers.get(page)
  if (chosen?.selector !== selector || chosen.documentId !== documentId) {
    throw new Error('The file chooser is no longer current. Open a new file chooser.')
  }
  return chosen
}

function failure(code: string, message: string) {
  return { ok: false, error: { code, message, recoverable: false } }
}

function successful(result: unknown): result is Observed {
  return !!result && typeof result === 'object' && 'ok' in result && result.ok === true
}

export function downloadTimeout() {
  return failure(
    'download_timeout',
    'The download timed out. Check Downloads for any completed files before trying again.'
  )
}

async function completedDownload(result: DownloadResult) {
  if (result === 'blocked')
    return failure(
      'download_blocked',
      'The source, permissions or file type did not match the approved download.'
    )
  const { record, cancelled } = result
  if (cancelled) return failure('download_cancelled', 'The download was cancelled.')
  if (
    record.status !== 'finished' ||
    !record.path ||
    !(await stat(record.path).catch(() => null))?.isFile()
  ) {
    return failure('download_failed', 'The file was not saved or is no longer available.')
  }
  return {
    ok: true,
    kind: 'browser.download',
    downloadId: record.id,
    fileName: record.fileName,
    path: record.path,
    bytes: record.receivedBytes,
  }
}

export async function watchDownload(
  browser: EmbeddedBrowserManager,
  label: string,
  trigger: Trigger,
  timeoutMs: number,
  signal: AbortSignal,
  expectedUrl?: string,
  accepts?: DownloadCheck
) {
  const { nativeLabel } = browser.state(label)
  const deadline = performance.now() + timeoutMs
  const watcher = browser.downloads.watchNext(nativeLabel, expectedUrl, accepts)
  try {
    if (signal.aborted) throw new Error('Browser operation cancelled')
    const action = await trigger(timeoutMs)
    if (!successful(action)) return action
    const result = await withTimeout(
      watcher.result.then(completedDownload),
      Math.max(0, Math.ceil(deadline - performance.now())),
      'download_timeout',
      signal
    ).catch(error => {
      if (error.message === 'download_timeout') return null
      throw error
    })
    return result ?? downloadTimeout()
  } finally {
    watcher.release()
  }
}

export async function browserTrigger(
  browser: EmbeddedBrowserManager,
  label: string,
  options: Record<string, unknown>,
  trigger: Trigger,
  signal: AbortSignal,
  guard: () => void
) {
  const expect = options.expect
  if (
    expect === 'dialog' &&
    options.accept === true &&
    (typeof options.dialogText !== 'string' ||
      !options.dialogText.trim() ||
      options.dialogText.length > 1024 ||
      (options.promptText !== undefined &&
        (typeof options.promptText !== 'string' || options.promptText.length > 1024)))
  ) {
    return failure(
      'dialog_text_required',
      'Specify the exact expected dialog text before accepting a dialog.'
    )
  }
  const timeout = Math.min(35000, Math.max(100, Number(options.eventTimeoutMs) || 10000))
  const deadline = performance.now() + timeout
  const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()))
  const page = browser.webContents(label)
  const tab = browser.tabs.byGuest(page.id)?.tab
  if (!tab || watching.has(page))
    return failure('trigger_busy', 'The tab is unavailable or already waiting for another event.')
  const documentId = tabDocumentId(tab)
  watching.add(page)
  try {
    if (expect === 'download') {
      guard()
      // Recheck the page and rules that authorized the click. An attachment
      // navigation can increment navigationRevision without committing a page.
      const source = page.getURL()
      const origin = siteAccessOrigin(source)
      const version = browser.profile.version
      return await watchDownload(
        browser,
        label,
        trigger,
        remaining(),
        signal,
        undefined,
        (_item, inPageUrl = source) =>
          !signal.aborted &&
          !page.isDestroyed() &&
          !browser.handoff(label) &&
          browser.profile.version === version &&
          page.getURL() === inPageUrl &&
          (inPageUrl === source || (origin !== null && siteAccessOrigin(inPageUrl) === origin))
      )
    }
    if (!['chooser', 'dialog', 'navigation'].includes(String(expect)))
      throw new Error('Invalid expected browser event')
    return await withDebuggerSession(page, async session => {
      const dialog = expect === 'dialog'
      const chooser = expect === 'chooser'
      const openingUrl = page.getURL()
      const dialogWatch = dialog ? watchNativeDialog(page) : undefined
      let finish!: (result: Observed) => void
      const received = new Promise<Observed>(resolve => {
        finish = resolve
      })
      let handling = false
      let started = false
      let committed = false
      let resolveNavigation!: () => void
      const navigation = new Promise<void>(resolve => {
        resolveNavigation = resolve
      })
      const start = (_event: unknown, _url: string, _sameDocument: boolean, main: boolean) => {
        if (main) started = true
      }
      const navigated = () => {
        if (documentId === tabDocumentId(tab)) return
        committed = true
        resolveNavigation()
        if (!dialog) finish({ ok: true, kind: 'browser.navigation' })
      }
      const inPage = (_event: unknown, _url: string, main: boolean) => {
        if (main) navigated()
      }
      const onMessage = (_: unknown, method: string, params: Record<string, unknown>) => {
        if (dialog && method === 'Page.javascriptDialogOpening') {
          noteNativeDialogOpening(page)
        }
        if (handling || signal.aborted || !remaining()) return
        if (chooser && method === 'Page.fileChooserOpened') {
          handling = true
          if (typeof params.backendNodeId !== 'number' || documentId !== tabDocumentId(tab)) {
            finish(
              failure(
                'chooser_changed',
                'The file chooser no longer belongs to the triggering document.'
              )
            )
            return
          }
          const selected = {
            selector: 'wework-chooser:' + randomUUID(),
            backendNodeId: params.backendNodeId,
            documentId,
            multiple: params.mode === 'selectMultiple',
          }
          choosers.set(page, selected)
          finish({
            ok: true,
            kind: 'browser.chooser',
            chooserId: selected.selector,
            multiple: selected.multiple,
          })
        }
        if (dialog && method === 'Page.javascriptDialogOpening') {
          handling = true
          let matches = false
          try {
            guard()
            matches =
              tabDocumentId(tab) === documentId &&
              params.url === openingUrl &&
              (!options.dialogText || params.message === options.dialogText) &&
              params.type !== 'beforeunload'
          } catch {
            matches = false
          }
          const accept = matches && options.accept === true
          dialogWatch?.expect(String(params.type ?? ''), String(params.message ?? ''))
          void browserCommand(
            session,
            'Page.handleJavaScriptDialog',
            {
              accept,
              ...(accept && params.type === 'prompt' && typeof options.promptText === 'string'
                ? { promptText: options.promptText }
                : {}),
            },
            signal,
            Math.max(1, remaining())
          ).then(
            () => {
              dialogWatch?.handled()
              finish(
                matches
                  ? {
                      ok: true,
                      kind: 'browser.dialog',
                      type: params.type,
                      message: String(params.message ?? '').slice(0, 1024),
                      accepted: accept,
                    }
                  : failure(
                      'dialog_changed',
                      'The dialog did not match the approved document or text.'
                    )
              )
            },
            () => {
              // CDP did not answer the dialog, so the renderer may still be
              // blocked. Leave the native box for the user to dismiss.
              dialogWatch?.close()
              finish(failure('dialog_unavailable', 'The browser dialog is no longer available.'))
            }
          )
        }
      }
      let interceptSent = false
      const setupTimeout = () =>
        failure(
          'event_timeout',
          'The browser did not prepare the requested event in time. No click was sent.'
        )
      try {
        try {
          await browserCommand(session, 'Page.enable', undefined, signal, remaining())
          if (chooser) {
            interceptSent = true
            await browserCommand(
              session,
              'Page.setInterceptFileChooserDialog',
              { enabled: true },
              signal,
              remaining()
            )
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'Browser command timed out')
            return setupTimeout()
          throw error
        }
        page.debugger.on('message', onMessage)
        if (expect === 'navigation' || dialog) {
          page.on('did-start-navigation', start)
          page.once('did-navigate', navigated)
          page.on('did-navigate-in-page', inPage)
        }
        guard()
        if (tabDocumentId(tab) !== documentId)
          return failure('stale_tab', 'The triggering document changed.')
        if (signal.aborted) throw new Error('Browser operation cancelled')
        if (!remaining()) return setupTimeout()
        let dispatched = false
        const action = await trigger(remaining(), () => {
          dispatched = true
        }).catch(error => {
          const code = (error as { code?: unknown } | null)?.code
          if (code === 'user_control' || code === 'approval_target_changed' || code === 'stale_tab')
            throw error
          if (
            dispatched &&
            (expect === 'navigation' || (dialog && handling)) &&
            tabDocumentId(tab) !== documentId &&
            !signal.aborted
          )
            return { ok: true }
          throw error
        })
        if (!successful(action)) return action
        const event: Observed = await withTimeout(
          received,
          remaining(),
          'event_timeout',
          signal
        ).catch(error => {
          if (error.message === 'event_timeout')
            return failure(
              'event_timeout',
              'The trigger ran without the expected event. Inspect the tab before trying again.'
            )
          throw error
        })
        if (event.ok && dialog && event.accepted && (options.waitForNavigation || started)) {
          const completed = await withTimeout(
            navigation.then(() => true),
            remaining(),
            'navigation_timeout',
            signal
          ).catch(error => {
            if (error.message === 'navigation_timeout') return false
            throw error
          })
          if (!completed)
            return {
              ...failure(
                'navigation_timeout',
                'The dialog was accepted but the page did not finish navigating. Check the tab before retrying.'
              ),
              accepted: true,
            }
        }
        if (event.ok && committed) {
          try {
            await browser.waitForNavigation(label, remaining(), signal)
          } catch (error) {
            if (
              signal.aborted ||
              !(error instanceof Error) ||
              !error.message.startsWith('Timed out')
            )
              throw error
            return {
              ...failure(
                'navigation_timeout',
                'Navigation started but the page did not finish loading. Check the tab before retrying.'
              ),
              accepted: event.accepted,
            }
          }
          return {
            ...event,
            navigated: true,
            url: publicPageUrl(page.getURL()),
            documentId: tabDocumentId(tab),
          }
        }
        return event
      } finally {
        page.debugger.off('message', onMessage)
        page.off('did-start-navigation', start)
        page.off('did-navigate', navigated)
        page.off('did-navigate-in-page', inPage)
        dialogWatch?.close()
        if (interceptSent && !page.isDestroyed())
          await cleanupBrowserCommand(session, 'Page.setInterceptFileChooserDialog', {
            enabled: false,
          })
      }
    })
  } finally {
    watching.delete(page)
  }
}
