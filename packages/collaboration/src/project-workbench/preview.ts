import type {
  Installation,
  Manifest,
  WorkbenchRuntime,
  WorkbenchParams,
} from './client'

// Both author and project management POSTs accept action=preview and either
// { manifest, files } or a granted releaseId. A preview never owns a live session.
export type PreparePreview = (
  input: WorkbenchParams,
  signal?: AbortSignal,
) => Promise<unknown>

function unavailable(): never {
  throw new Error('UNAVAILABLE')
}

function previewBundle(input: unknown) {
  if (!input || typeof input !== 'object') return unavailable()
  const { bundle, expiresAt, preview, sessionId } = input as Record<
    string,
    unknown
  >
  if (
    preview !== true ||
    sessionId !== undefined ||
    typeof expiresAt !== 'string' ||
    !bundle
  )
    return unavailable()
  return { bundle: bundle as import('./client').WorkbenchFiles, expiresAt }
}

export function previewRuntime(
  manifest: Manifest,
  prepare: (signal?: AbortSignal) => Promise<unknown>,
  sampleName: string,
) {
  const approved = [...manifest.required, ...(manifest.optional ?? [])]
  const installation: Installation = {
    id: 'preview',
    name: sampleName,
    enabled: true,
    revision: 1,
    settings: {},
    approved,
    release: {
      manifest,
      id: 'preview',
      appId: 'preview',
      name: sampleName,
      version: manifest.version,
      owned: false,
      granted: false,
    },
  }
  const sample = {
    id: 'sample-1',
    title: sampleName,
    status: 'open',
    revision: 1,
  }
  const projectId = 'preview'
  let expiresAt = ''
  const store = new Map<
    string,
    Map<string, { key: string; revision: number; value: unknown }>
  >()
  let size = 0
  const client: WorkbenchRuntime = {
    projectId,
    async launch(_id, signal) {
      const entry = previewBundle(await prepare(signal))
      expiresAt = entry.expiresAt
      return {
        ...entry,
        sessionId: 'preview',
        context: {
          preview: true,
          project: { id: projectId, name: sampleName },
          user: { id: 'sample-user', role: 'Owner' },
          installationId: installation.id,
          version: manifest.version,
          settings: {},
          capabilities: approved,
        },
      }
    },
    async call(_session, method, params) {
      switch (method) {
        case 'session.close':
          store.clear()
          size = 0
          return {}
        case 'session.renew':
          return { expiresAt }
        case 'issues.list':
          return { items: [sample], nextCursor: null }
        case 'issues.get':
          return params.issueId === sample.id ? sample : unavailable()
        case 'project.statuses':
          return [{ id: 'open', name: sampleName }]
        case 'project.members':
          return [{ id: 'sample-user', name: sampleName }]
        case 'comments.list':
        case 'resources.listIssues':
        case 'resources.listByIssue':
          return { items: [], nextCursor: null }
        case 'data.list':
        case 'data.get':
        case 'data.put':
        case 'data.delete':
          break
        default:
          return unavailable()
      }
      const {
        collection,
        scope = 'project',
        issueId = '',
        key,
        revision = 0,
      } = params
      if (
        ![scope, collection, issueId].every(
          (v) => typeof v === 'string' && v.length <= 128,
        )
      )
        return unavailable()
      const bucket = JSON.stringify([scope, collection, issueId])
      const records = store.get(bucket)
      if (method === 'data.list')
        return { items: Array.from(records?.values() ?? []), nextCursor: null }
      if (typeof key !== 'string' || key.length > 255) return unavailable()
      const previous = records?.get(key)
      if (method === 'data.get') return previous ?? null
      if ((previous?.revision ?? 0) !== revision)
        throw Object.assign(new Error('CONFLICT'), { status: 409 })
      if (method === 'data.delete') {
        if (records?.delete(key)) size--
        if (!records?.size) store.delete(bucket)
        return null
      }
      if (!previous && size >= 100) return unavailable()
      const encoded = JSON.stringify(params.value)
      if (!encoded || encoded.length > 16384) return unavailable()
      const item = {
        key,
        revision: (previous?.revision ?? 0) + 1,
        value: JSON.parse(encoded),
      }
      if (!previous) size++
      if (!records) store.set(bucket, new Map([[key, item]]))
      else records.set(key, item)
      return item
    },
  }
  return { client, installation }
}
