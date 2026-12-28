import { isDeepStrictEqual } from 'node:util'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isJsonObject, LocalJsonReadError, readLocalJson } from '../runtime/local-json.js'
import { fixedTabsReturnedFromWindow } from './fixed-workspace-window-restore.js'

// Windows can deny replacement while another process holds a file handle.
// Keep the original visible and only repeat the atomic rename, never the write.
async function replaceFile(temporary: string, path: string): Promise<void> {
  for (let backoff = 10; ; backoff *= 2) {
    try {
      return await rename(temporary, path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (
        process.platform !== 'win32' ||
        backoff > 80 ||
        (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      )
        throw error
      await delay(backoff)
    }
  }
}

export class PreferencesStore {
  private operation = Promise.resolve()
  protected closed = false
  private failure: LocalJsonReadError | null = null
  private readonly writes = new Set<Promise<unknown>>()
  private closing?: Promise<void>
  private diagnosticsConsent = new AbortController()
  private readonly closedWindows = new Set<string>()

  constructor(private readonly dataDirectory: string) {}

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.diagnosticsConsent.abort()
    const writes = Promise.allSettled(this.writes)
    this.closing = this.operation.then(async () => {
      const failed = (await writes).find(write => write.status === 'rejected')
      if (failed) throw failed.reason
    })
    return this.closing
  }

  get readFailure(): LocalJsonReadError | null {
    return this.failure
  }

  read(): Promise<Record<string, unknown>> {
    return this.readSnapshot().then(snapshot => snapshot.preferences)
  }

  readSnapshot(): Promise<{ preferences: Record<string, unknown>; readable: boolean }> {
    return this.serial(async () => {
      const preferences = await this.readFile()
      return { preferences, readable: this.readFailure === null }
    })
  }

  editWorkspaceTabs(
    previous: Record<string, unknown>,
    edit: Record<string, unknown>,
    verify: () => Promise<void>
  ) {
    return this.save<never>({}, undefined, async current => {
      if (
        !isDeepStrictEqual(current.fixedWorkspaceTabs, previous.fixedWorkspaceTabs) ||
        current.startupWorkspaceTabId !== previous.startupWorkspaceTabId ||
        current.defaultWorkspaceTab !== previous.defaultWorkspaceTab ||
        !Array.isArray(edit.fixedWorkspaceTabs) ||
        typeof edit.startupWorkspaceTabId !== 'string'
      )
        throw new Error('Invalid or stale workspace tabs')
      await verify()
      return {
        fixedWorkspaceTabs: edit.fixedWorkspaceTabs,
        startupWorkspaceTabId: edit.startupWorkspaceTabId,
      }
    })
  }

  /**
   * Resolves to `null`, without writing, when the window holds no pinned tab.
   * The whole edit is queued at once, so closing the store still drains it.
   */
  returnWindowTabs(windowLabel: string): Promise<Record<string, unknown> | null> {
    this.closedWindows.add(windowLabel)
    return this.save<null>({}, undefined, async current => {
      const fixedWorkspaceTabs = fixedTabsReturnedFromWindow(
        current.fixedWorkspaceTabs,
        windowLabel
      )
      return fixedWorkspaceTabs && { fixedWorkspaceTabs }
    }).catch(error => {
      // The saved tabs still name this window, so a runtime restart reopens it.
      this.closedWindows.delete(windowLabel)
      throw error
    })
  }

  editQuickPhrase(id: string, edit: Record<string, unknown>, verify: () => Promise<void>) {
    return this.save<never>({}, undefined, async current => {
      const items = current.quickPhrases === undefined ? edit.defaults : current.quickPhrases
      if (!Array.isArray(items)) throw new Error('Invalid saved phrases')
      const index = items.findIndex(item => item?.id === id)
      if (!isDeepStrictEqual(index < 0 ? null : items[index], edit.previous))
        throw new Error('Phrase changed while editing')
      const next = edit.next
      if (next === null && index >= 0) items.splice(index, 1)
      else if (isJsonObject(next) && next.id === id) items[index < 0 ? items.length : index] = next
      else throw new Error('Invalid phrase edit')
      await verify()
      return { quickPhrases: items }
    })
  }

  update(
    patch: Record<string, unknown>,
    expectedTelemetryConsentRevision?: number
  ): Promise<Record<string, unknown>> {
    return this.save<never>(patch, expectedTelemetryConsentRevision)
  }

  private save<Skipped extends null = never>(
    patch: Record<string, unknown>,
    expectedTelemetryConsentRevision?: number,
    prepare?: (current: Record<string, unknown>) => Promise<Record<string, unknown> | Skipped>
  ): Promise<Record<string, unknown> | Skipped> {
    const revoking = patch.telemetryEnabled === false || patch.detailedTelemetryEnabled === false
    const consent = this.diagnosticsConsent
    if (revoking) {
      consent.abort()
      this.diagnosticsConsent = new AbortController()
      this.diagnosticsConsent.abort()
    }
    return this.trackWrite(async () => {
      const current = await this.readFile()
      if (this.readFailure) throw this.readFailure
      if (prepare) {
        const prepared = await prepare(current)
        if (prepared === null) return prepared
        patch = prepared
      }
      // A tab edit based on an older read must not assign a tab to a closed window.
      for (const windowLabel of this.closedWindows) {
        const tabs = fixedTabsReturnedFromWindow(patch.fixedWorkspaceTabs, windowLabel)
        if (tabs) patch = { ...patch, fixedWorkspaceTabs: tabs }
      }
      const revision =
        Number.isSafeInteger(current.telemetryConsentRevision) &&
        Number(current.telemetryConsentRevision) >= 0
          ? Number(current.telemetryConsentRevision)
          : 0
      if (
        (patch.telemetryEnabled === true || patch.detailedTelemetryEnabled === true) &&
        expectedTelemetryConsentRevision !== undefined &&
        expectedTelemetryConsentRevision !== revision
      )
        throw new Error('Telemetry preference changed in another window; refresh and retry')
      const preferences = { ...current, ...patch }
      delete preferences.telemetryConsentRevision
      if (revoking) {
        preferences.detailedTelemetryEnabled = false
        delete preferences.detailedTelemetryDestination
      }
      if (
        typeof patch.telemetryEnabled === 'boolean' ||
        typeof patch.detailedTelemetryEnabled === 'boolean'
      ) {
        preferences.telemetryConsentRevision = revision + 1
      } else if (Object.hasOwn(current, 'telemetryConsentRevision')) {
        preferences.telemetryConsentRevision = revision
      }
      const path = this.path()
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.${process.pid}.tmp`
      try {
        await writeFile(temporary, `${JSON.stringify(preferences, null, 2)}\n`, { mode: 0o600 })
        await replaceFile(temporary, path)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
      if (
        !this.closed &&
        consent === this.diagnosticsConsent &&
        patch.detailedTelemetryEnabled === true &&
        preferences.telemetryEnabled === true
      ) {
        this.diagnosticsConsent = new AbortController()
        consent.abort()
      }
      return preferences
    })
  }

  async readDiagnosticsConsent() {
    const { signal } = this.diagnosticsConsent
    if (signal.aborted) return
    const preferences = await this.read()
    if (
      signal.aborted ||
      preferences.telemetryEnabled !== true ||
      preferences.detailedTelemetryEnabled !== true
    )
      return
    return { signal, destination: preferences.detailedTelemetryDestination }
  }

  clear(): Promise<void> {
    this.diagnosticsConsent.abort()
    return this.trackWrite(() => rm(this.path(), { force: true }))
  }

  private path(): string {
    return join(this.dataDirectory, 'app-preferences.json')
  }

  private async readFile(): Promise<Record<string, unknown>> {
    this.failure = null
    try {
      return (await readLocalJson(this.path(), isJsonObject)) ?? {}
    } catch (error) {
      if (!(error instanceof LocalJsonReadError)) throw error
      this.failure = error
      console.warn('[Preferences] Settings are temporarily read-only', {
        code: error.code,
      })
      return {}
    }
  }

  private trackWrite<Result>(operation: () => Promise<Result>): Promise<Result> {
    return this.trackPendingWrite(this.serial(operation))
  }

  protected trackPendingWrite<Result>(result: Promise<Result>): Promise<Result> {
    this.writes.add(result)
    const done = () => this.writes.delete(result)
    void result.then(done, done)
    return result
  }

  private serial<Result>(operation: () => Promise<Result>): Promise<Result> {
    if (this.closed) return Promise.reject(new Error('Preferences are closed'))
    const result = this.operation.then(operation, operation)
    this.operation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
