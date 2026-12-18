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
const origin = 'https://wb-' + 'a'.repeat(40) + '.apps.example.net'
const expiresAt = '2099-01-01T00:00:00Z'

it('rejects production asset tickets and ignores server-supplied account and project context', async () => {
  const runtime = (entryUrl: string) =>
    previewRuntime(
      manifest,
      async () => ({ entryUrl, expiresAt, context: { user: { id: 'real' } } }),
      'Example',
    ).client
  await expect(
    runtime(origin + '/api/v1/workbench-assets/token/dist/index.html').launch(
      'preview',
    ),
  ).rejects.toThrow()
  const session = await runtime(
    origin + '/api/v1/workbench-preview-assets/token/dist/index.html',
  ).launch('preview')
  expect(session.context.user.id).toBe('sample-user')
  expect(session.context.project.id).toBe('preview')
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
