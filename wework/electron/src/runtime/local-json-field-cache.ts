import type { BigIntStats } from 'node:fs'
import { mkdir, open, rename, stat, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { LocalJsonReadError, parseLocalJson } from './local-json.js'

function contentIdentity(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`
}

function fileIdentity(info: BigIntStats): string {
  return `${contentIdentity(info)}:${info.ctimeNs}`
}

/** Retain just one validated field of a local JSON file. Callers serialize reads and writes. */
export class LocalJsonFieldCache<Document, Value> {
  private cached: { identity: string; value: Value } | undefined

  constructor(
    private readonly path: string,
    private readonly validate: (value: unknown, path: string) => value is Document,
    private readonly project: (document: Document | null) => Value
  ) {}

  readDocument(): Promise<Document | null> {
    return this.withReadableFile(null, (file, identity) => this.load(file, identity))
  }

  readValue(): Promise<Value> {
    return this.withReadableFile(this.project(null), async (file, identity) => {
      if (this.cached?.identity === identity) return this.cached.value
      const document = await this.load(file, identity)
      return this.project(document)
    })
  }

  invalidate(): void {
    this.cached = undefined
  }

  async writeDocument(document: Document, content: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.tmp`
    const file = await open(temporary, 'w', 0o600)
    let written: BigIntStats | null
    try {
      await file.writeFile(content)
      written = await file.stat({ bigint: true }).catch(() => null)
    } finally {
      await file.close()
    }
    await rename(temporary, this.path)
    // A failed write leaves the original field untouched. Cache only an actual
    // committed file, and never turn a post-commit metadata failure into a write failure.
    this.invalidate()
    const committed = await stat(this.path, { bigint: true }).catch(() => null)
    if (written && committed && contentIdentity(written) === contentIdentity(committed)) {
      this.cached = { identity: fileIdentity(committed), value: this.project(document) }
    }
  }

  private async withReadableFile<Result>(
    missing: Result,
    read: (file: FileHandle, identity: string) => Promise<Result>
  ): Promise<Result> {
    let file: FileHandle | undefined
    try {
      file = await open(this.path, 'r')
      const info = await file.stat({ bigint: true })
      if (!info.isFile()) {
        throw new LocalJsonReadError(this.path, info.isDirectory() ? 'EISDIR' : 'NOT_REGULAR_FILE')
      }
      return await read(file, fileIdentity(info))
    } catch (error) {
      this.invalidate()
      if (error instanceof LocalJsonReadError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (!file && code === 'ENOENT') return missing
      throw new LocalJsonReadError(this.path, code ?? 'READ_FAILED')
    } finally {
      await file?.close()
    }
  }

  private async load(file: FileHandle, identity: string): Promise<Document> {
    const document = parseLocalJson(this.path, await file.readFile('utf8'), this.validate)
    if (fileIdentity(await file.stat({ bigint: true })) !== identity) {
      throw new LocalJsonReadError(this.path, 'CHANGED_DURING_READ')
    }
    this.cached = { identity, value: this.project(document) }
    return document
  }
}
