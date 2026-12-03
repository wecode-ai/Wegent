import { randomUUID } from 'node:crypto'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

export async function privateFile(filename, contents) {
  const file = await open(filename, 'wx', 0o600)
  try {
    await file.writeFile(contents)
    await file.sync()
  } finally {
    await file.close()
  }
}

export async function persistConfig(filename, config, validateContents = () => {}) {
  const contents = `${JSON.stringify(config, null, 2)}\n`
  validateContents(contents)
  const temporary = path.join(path.dirname(filename), `.config-${randomUUID()}.tmp`)
  try {
    await privateFile(temporary, contents)
    await rename(temporary, filename)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function removeOwnedCredential(previousFile, directory, isReferenced) {
  if (typeof previousFile !== 'string') return
  const filename = path.resolve(directory, previousFile)
  if (
    path.dirname(filename) !== directory ||
    !/^credential-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      path.basename(filename)
    ) ||
    isReferenced(filename)
  )
    return
  try {
    if ((await lstat(filename)).isFile()) await unlink(filename)
  } catch {
    // Credential cleanup must not invalidate an already saved configuration.
  }
}
