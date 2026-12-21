import { expect, it } from 'vitest'
import { previewRuntime } from './preview'
import type { Manifest } from './client'

const manifest: Manifest = {
  schemaVersion: 1,
  version: '1',
  surface: 'project',
  runtime: 'web',
  entry: 'dist/index.html',
  protocolMajor: 1,
  required: ['issues.read', 'data.read', 'data.write', 'agents.invoke'],
}
const expiresAt = '2099-01-01T00:00:00Z'

it('rejects live sessions and ignores server-supplied account and project context', async () => {
  const bundle = {
    entry: manifest.entry,
    files: { [manifest.entry]: btoa('<p>test</p>') },
  }
  const runtime = (extra: object) =>
    previewRuntime(
      manifest,
      async () => ({
        bundle,
        expiresAt,
        context: { user: { id: 'real' } },
        ...extra,
      }),
      'Example',
    ).client
  await expect(
    runtime({ sessionId: 'live' }).launch('preview'),
  ).rejects.toThrow()
  await expect(
    runtime({ preview: true, sessionId: 'live' }).launch('preview'),
  ).rejects.toThrow()
  await expect(
    runtime({ preview: true, bundle: null }).launch('preview'),
  ).rejects.toThrow()
  const session = await runtime({ preview: true }).launch('preview')
  expect(session.bundle).toEqual(bundle)
  expect(session.context.user.id).toBe('sample-user')
  expect(session.context.project.id).toBe('preview')
})

it('cancels a pending preview upload when its frame closes', async () => {
  const stop = new AbortController()
  const { client } = previewRuntime(
    manifest,
    (signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
      }),
    'Example',
  )
  const launch = client.launch('preview', stop.signal)
  stop.abort()
  await expect(launch).rejects.toMatchObject({ name: 'AbortError' })
})

it('keeps preview state ephemeral and never dispatches real operations', async () => {
  const { client } = previewRuntime(
    manifest,
    async () => {
      throw new Error('unexpected network')
    },
    'Example',
  )
  const key = { collection: 'cases', key: '1' }
  await client.call('preview', 'data.put', { ...key, value: 1 })
  expect(await client.call('preview', 'data.get', key)).toEqual({
    key: '1',
    revision: 1,
    value: 1,
  })
  for (const method of [
    'issues.create',
    'connectors.invoke',
    'agents.invoke',
    'files.preview',
  ]) {
    await expect(client.call('preview', method, {})).rejects.toThrow(
      'UNAVAILABLE',
    )
  }
  await client.call('preview', 'session.close', {})
  expect(await client.call('preview', 'data.get', key)).toBeNull()
})
