import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import { sha256 } from '../runtime/component-content-hash.js'
import {
  approveTemporaryConnectionPackage,
  prepareConnectionPluginPackage,
  listTemporaryConnectionApprovals,
  restoreTemporaryConnectionPackage,
  revokeTemporaryConnectionApproval,
  saveTemporaryConnectionApproval,
} from './connection-plugin-package.js'

test('editable connector sources cannot change an already prepared installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'connection-package-'))
  try {
    const source = join(root, 'source')
    const cache = join(root, 'cache')
    const example = new URL(
      '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/',
      import.meta.url
    )
    await cp(example, source, { recursive: true })
    const first = await prepareConnectionPluginPackage(source, cache)
    expect(first.version).toBe('1.0.0')
    expect(await prepareConnectionPluginPackage(source, cache)).toEqual(first)
    await writeFile(join(source, 'index.js'), 'export const inject = []')
    const changed = await prepareConnectionPluginPackage(source, cache)
    expect(changed.sha256).not.toBe(first.sha256)
    expect(await sha256(first.target)).toBe(first.sha256)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('only native approval can stage the exact temporary connector snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'connection-approval-'))
  try {
    const source = join(root, 'source')
    const cache = join(root, 'cache')
    const example = new URL(
      '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/',
      import.meta.url
    )
    await cp(example, source, { recursive: true })
    const prepared = await prepareConnectionPluginPackage(source, cache)
    const entry = await readFile(join(source, 'index.js'), 'utf8')
    await expect(
      approveTemporaryConnectionPackage(source, cache, async () => false)
    ).rejects.toThrow('cancelled')
    expect((await readdir(cache)).some(name => name.startsWith('.temporary-connection-'))).toBe(
      false
    )
    const accepted = await approveTemporaryConnectionPackage(source, cache, async identity => {
      expect(identity.sha256).toBe(prepared.sha256)
      await writeFile(join(source, 'index.js'), 'changed')
      return true
    })
    expect(await readFile(join(accepted.root, 'index.js'), 'utf8')).toBe(entry)
    expect(accepted.sha256).toBe(prepared.sha256)

    const scope = 'assistant:7:@primary'
    const account = 'a'.repeat(64)
    const otherAccount = 'b'.repeat(64)
    expect(await saveTemporaryConnectionApproval(cache, account, scope, accepted)).toBe(true)
    expect(await saveTemporaryConnectionApproval(cache, account, scope, accepted)).toBe(false)
    await rm(accepted.home, { recursive: true, force: true })
    expect(await listTemporaryConnectionApprovals(cache, account, scope)).toEqual([prepared.sha256])
    expect(await listTemporaryConnectionApprovals(cache, otherAccount, scope)).toEqual([])
    await revokeTemporaryConnectionApproval(cache, otherAccount, scope, prepared.sha256)
    expect(await listTemporaryConnectionApprovals(cache, account, 'assistant:8:@primary')).toEqual(
      []
    )
    await expect(
      restoreTemporaryConnectionPackage(cache, account, 'assistant:8:@primary', prepared.sha256)
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      restoreTemporaryConnectionPackage(cache, otherAccount, scope, prepared.sha256)
    ).rejects.toMatchObject({ code: 'ENOENT' })
    const restored = await restoreTemporaryConnectionPackage(cache, account, scope, prepared.sha256)
    expect(await readFile(join(restored.root, 'index.js'), 'utf8')).toBe(entry)
    await writeFile(prepared.target, 'wrong package')
    await expect(
      restoreTemporaryConnectionPackage(cache, account, scope, prepared.sha256)
    ).rejects.toThrow('approved SHA-256')
    await revokeTemporaryConnectionApproval(cache, account, scope, prepared.sha256)
    expect(await listTemporaryConnectionApprovals(cache, account, scope)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
