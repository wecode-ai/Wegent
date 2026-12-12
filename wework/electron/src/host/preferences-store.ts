import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { LocalJsonFieldCache } from '../runtime/local-json-field-cache.js'
import { isJsonObject, LocalJsonReadError, readLocalJson } from '../runtime/local-json.js'

export class PreferencesStore {
  private operation = Promise.resolve()
  private closed = false
  private failure: LocalJsonReadError | null = null
  private readonly writes = new Set<Promise<unknown>>()
  private closing?: Promise<void>
  private diagnosticsConsent = new AbortController()
  private readonly cloudProfile: LocalJsonFieldCache<Record<string, unknown>, unknown>

  constructor(private readonly dataDirectory: string) {
    this.cloudProfile = new LocalJsonFieldCache(this.path(), isJsonObject, preferences =>
      structuredClone(preferences?.cloudConnection ?? null)
    )
  }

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

  readCloudProfile(): Promise<{ profile: unknown; readable: boolean }> {
    return this.serial(async () => {
      const profile = await this.readPreference(() => this.cloudProfile.readValue(), null)
      return { profile: structuredClone(profile), readable: this.readFailure === null }
    })
  }

  update(
    patch: Record<string, unknown>,
    expectedTelemetryConsentRevision?: number
  ): Promise<Record<string, unknown>> {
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
      await this.cloudProfile.writeDocument(
        preferences,
        `${JSON.stringify(preferences, null, 2)}\n`
      )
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
    return this.trackWrite(async () => {
      await rm(this.path(), { force: true })
      this.cloudProfile.invalidate()
    })
  }

  private path(): string {
    return join(this.dataDirectory, 'app-preferences.json')
  }

  private readFile(): Promise<Record<string, unknown>> {
    return this.readPreference(
      async () => (await readLocalJson(this.path(), isJsonObject)) ?? {},
      {}
    )
  }

  private async readPreference<Result>(
    read: () => Promise<Result>,
    fallback: Result
  ): Promise<Result> {
    this.failure = null
    try {
      return await read()
    } catch (error) {
      if (!(error instanceof LocalJsonReadError)) throw error
      this.failure = error
      console.warn('[Preferences] Settings are temporarily read-only', {
        code: error.code,
      })
      return fallback
    }
  }

  private trackWrite<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.serial(operation)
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
