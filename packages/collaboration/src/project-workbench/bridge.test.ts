import { createHistoryGuard } from './history'
import { invocationBindings } from './parseBindings'
import { createWorkbenchClient, type WorkbenchSession } from './client'
import { panelTitle, forIssue } from './issuePanel'
import { invokeConnector } from './connector'
import { negotiateCapabilities, permitsOperation } from './protocol'
import { describe, it, expect } from 'vitest'
import { acceptsHandshake, validLocation } from './bridge'
import { sandboxUrl } from './sandbox'
import { prepareFiles } from './sandboxFiles'
import { packageFiles } from './bundle'

describe('isolated project application', () => {
  it.each([false, true])(
    'guards one traversal for two dirty frames (approve=%s)',
    async (approve) => {
      const guard = createHistoryGuard()
      const routed: string[] = []
      let prompts = 0
      async function confirm(proceed: () => void) {
        prompts++
        expect(history.currentEntry.key).toBe('editor')
        if (approve) proceed()
      }
      class History extends EventTarget {
        currentEntry = { key: 'editor' }
        traverseTo(key: string) {
          return { finished: this.visit(key) }
        }
        async visit(key: string) {
          guard.changed(this.currentEntry.key)
          this.currentEntry = { key }
          let stopped = false
          const event = {
            stopImmediatePropagation() {
              stopped = true
            },
          }
          const first = guard.pop(this, event, confirm)
          if (!stopped) {
            const second = guard.pop(this, event, confirm)
            if (!stopped) routed.push(key)
            await second
          }
          await first
        }
      }
      const history = new History()
      await history.visit('board')
      expect(prompts).toBe(1)
      expect(routed).toEqual(approve ? ['board'] : [])
      expect(history.currentEntry.key).toBe(approve ? 'board' : 'editor')
    },
  )

  const host = 'https://wegent.example.org'
  const origin = 'null'

  it('accepts a single origin, window, nonce and protocol version for the active frame', () => {
    const source = {} as Window
    const data = {
      type: 'wegent.workbench.ready',
      protocolMajor: 1,
      nonce: 'new',
    }
    const request = { data, source, origin } as MessageEvent
    expect(acceptsHandshake(request, source, 'new')).toBe(true)
    const boot = {
      ...request,
      data: { ...data, type: 'wegent.workbench.bootstrap' },
    }
    expect(acceptsHandshake(boot as MessageEvent, source, 'new')).toBe(false)
    expect(
      acceptsHandshake({ ...boot, ports: [{}] } as MessageEvent, source, 'new'),
    ).toBe(true)
    expect(acceptsHandshake(request, {} as Window, 'new')).toBe(false)
    expect(acceptsHandshake({ ...request, origin: host }, source, 'new')).toBe(
      false,
    )
    expect(acceptsHandshake(request, source, 'old')).toBe(false)
    expect(acceptsHandshake(request, null, 'new')).toBe(false)
    expect(
      acceptsHandshake(
        { ...request, data: { ...data, protocolMajor: 2 } },
        source,
        'new',
      ),
    ).toBe(false)
  })
  it('keeps the handshake challenge out of network requests and rejects unsafe entries', () => {
    const url = new URL(sandboxUrl('a'.repeat(48)))
    expect(url.protocol).toBe('data:')
    expect(url.origin).toBe('null')
    expect(url.hash).toBe('#wegentNonce=' + 'a'.repeat(48))
    expect(() => sandboxUrl('"><script>')).toThrow()
    for (const entry of [
      host + '/untrusted.html',
      'data:text/html,hello',
      'http://example.net',
      'https://user@app.example.net',
      'dist/../escape.html',
    ]) {
      expect(() =>
        prepareFiles({ entry, files: { [entry]: 'YQ==' } }, entry),
      ).toThrow()
    }
    expect(validLocation('画布/41?layer=1')).toBe(true)
    expect(validLocation('invalid\nposition')).toBe(false)
  })
  it('resolves local modules without evaluating scripts or rewriting text and comments', () => {
    const entry = 'dist/index.html'
    const source = [
      "import { app } from '../sdk.js'",
      "export { app } from '../sdk.js'",
      "const next = () => import('./more.mjs')",
      "// import 'https://external.invalid'",
      'const literal = "import \'./fake.js\'"',
      "throw new Error('Never executed by host')",
    ].join('\n')
    const files = {
      [entry]: btoa('<script type="module" src="./js/main.js"></script>'),
      'dist/js/main.js': btoa(source),
      'dist/sdk.js': btoa("import './js/main.js'"),
      'dist/js/more.mjs': btoa('export default 1'),
    }
    const prepared = prepareFiles({ entry, files }, entry)
    const read = (path: string) =>
      new TextDecoder().decode(prepared.message.files.get(path)!.data)
    expect(read('dist/js/main.js')).toBe(
      source
        .replaceAll('../sdk.js', '@wb/2')
        .replace("'./more.mjs'", '"@wb/3"'),
    )
    expect(read('dist/sdk.js')).toBe("import '@wb/1'")
    expect(() => prepareFiles({ entry, files }, 'dist/other.html')).toThrow()
    expect(() =>
      prepareFiles({ entry, files: { ...files, 'dist/x.js': '!' } }, entry),
    ).toThrow()
  })
  it('uploads the manifest entry and built assets without reading authoring files or traversal paths', async () => {
    const source = (path: string, content: string) => ({
      path,
      size: content.length,
      read: async () => new TextEncoder().encode(content),
    })
    const metadata = {
      schemaVersion: 1,
      protocolMajor: 1,
      version: '1',
      surface: 'project',
      runtime: 'web',
      entry: 'dist/index.html',
      required: [],
    }
    const manifest = source('app/project-app.json', JSON.stringify(metadata))
    const index = source('app/dist/index.html', 'hello')
    const outside = {
      path: 'app/.env',
      size: 1,
      read: async () => {
        throw new Error('must not read')
      },
    }
    const bundle = await packageFiles([
      manifest,
      index,
      outside,
      source('app/dist/assets/app.js', 'ok'),
    ])
    expect(bundle.files).toEqual({
      'dist/index.html': 'aGVsbG8=',
      'dist/assets/app.js': 'b2s=',
    })
    await expect(
      packageFiles([manifest, index, { ...outside, path: 'app/dist/../.env' }]),
    ).rejects.toThrow('UNSAFE_PATH')
    await expect(packageFiles([manifest, outside])).rejects.toThrow('NO_ENTRY')
    const invalid = source(
      manifest.path,
      JSON.stringify({ ...metadata, optional: {} }),
    )
    await expect(packageFiles([invalid, index])).rejects.toThrow(
      'INVALID_MANIFEST',
    )
    await expect(
      packageFiles([
        manifest,
        ...Array(513).fill({ ...outside, path: index.path }),
      ]),
    ).rejects.toThrow('TOO_MANY_FILES')
    const controller = new AbortController()
    const pending = packageFiles(
      [manifest, { ...outside, path: index.path }],
      controller.signal,
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

it('imports a portable project ZIP and rejects paths changed by normalization and symlinks', async () => {
  const { default: JSZip } = await import('jszip')
  const { readZip } = await import('./bundle')
  const zip = new JSZip()
  zip.file(
    'project-app.json',
    JSON.stringify({
      schemaVersion: 1,
      protocolMajor: 1,
      version: '1',
      surface: 'project',
      runtime: 'web',
      entry: 'dist/index.html',
      required: [],
    }),
  )
  zip.file('dist/index.html', 'app')
  const upload = async () =>
    readZip(
      new File(
        [
          await zip.generateAsync({
            type: 'arraybuffer',
            platform: 'UNIX',
            compression: 'DEFLATE',
          }),
        ],
        'example.zip',
      ),
    )
  expect((await upload()).files).toEqual({ 'dist/index.html': 'YXBw' })
  zip.file('dist/link.js', '/file', { unixPermissions: 0o120777 })
  await expect(upload()).rejects.toThrow('UNSAFE_TYPE')
  zip.remove('dist/link.js')
  zip.file('dist/x/../index.html', 'invalid')
  await expect(upload()).rejects.toThrow('UNSAFE_PATH')
})

it('persists only approved identifier bindings and rejects ambiguous tool mappings', () => {
  const form = new FormData()
  form.set('agentIds', 'alpha, beta, alpha')
  form.append('connection', 'audit')
  form.append('operation', 'lookup')
  form.append('tool', 'audit.lookup')
  expect(invocationBindings(form, [])).toEqual({})
  expect(
    invocationBindings(form, ['agents.invoke', 'connectors.invoke']),
  ).toEqual({
    agentIds: ['alpha', 'beta'],
    connectors: { audit: { lookup: 'audit.lookup' } },
  })
  form.set('agentIds', 'sk-not-an-id')
  expect(() => invocationBindings(form, ['agents.invoke'])).toThrow(
    'INVALID_BINDING',
  )
  form.append('connection', 'audit')
  form.append('operation', 'lookup')
  form.append('tool', 'audit.other')
  expect(() => invocationBindings(form, ['connectors.invoke'])).toThrow(
    'DUPLICATE_BINDING',
  )
})

describe('capability negotiation', () => {
  const manifest = {
    schemaVersion: 1,
    protocolMajor: 1,
    version: '1.0',
    runtime: 'web',
    surface: 'project',
    entry: 'dist/index.html',
    required: ['issues.read'],
    optional: [
      'ui.openAssistant',
      'unknown.optional',
      'data.put',
      'comments.create',
    ],
  } as const
  const app = {
    ...manifest,
    required: [...manifest.required],
    optional: [...manifest.optional],
  }
  const approved = [
    'issues.read',
    'ui.openAssistant',
    'unknown.optional',
    'data.put',
    'agents.invoke',
  ]

  it('exposes a panel only with an active project grant, declaration and read approval', () => {
    const permissions = ['ui.issuePanel', 'issues.read']
    const release = {
      id: 'release',
      appId: 'app',
      name: 'Example',
      version: app.version,
      manifest: {
        ...app,
        optional: ['ui.issuePanel'],
        issuePanel: { title: 'Details' },
      },
      granted: true,
      owned: false,
    }
    const panel = {
      id: 'install',
      name: 'Support',
      enabled: true,
      revision: 1,
      release,
      settings: {},
      approved: permissions,
    }
    expect(panelTitle(panel)).toBe('Details')
    expect(panelTitle(panel, ['ui.issuePanel'])).toBeNull()
    expect(panelTitle({ ...panel, approved: ['ui.issuePanel'] })).toBeNull()
    expect(panelTitle({ ...panel, approved: ['issues.read'] })).toBeNull()
    expect(panelTitle({ ...panel, archived: true })).toBeNull()
    expect(
      panelTitle({ ...panel, release: { ...release, granted: false } }),
    ).toBeNull()
    const undeclared = { ...release.manifest, optional: [] }
    expect(
      panelTitle({ ...panel, release: { ...release, manifest: undeclared } }),
    ).toBeNull()
    expect(permitsOperation('ui.issuePanel', new Set(permissions))).toBe(false)
  })

  it('rejects and closes an Issue session when its server scope or permission changed', async () => {
    const context: WorkbenchSession['context'] = {
      issueId: '42',
      surface: 'issuePanel',
      installationId: 'install',
      project: { id: 'project', name: 'Project' },
      user: { id: '1', role: 'member' },
      capabilities: ['ui.issuePanel', 'issues.read'],
      version: app.version,
      settings: {},
    }
    const client = createWorkbenchClient('project', async () => {
      throw Error('Unexpected request')
    })
    let closed = false
    client.call = async (_, method) => {
      closed = method === 'session.close'
    }
    const scoped = forIssue(client, '42')
    for (const change of [
      { issueId: '43' },
      { surface: 'project' as const },
      { installationId: 'other' },
      { capabilities: ['issues.read'] },
      { capabilities: ['ui.issuePanel'] },
      {},
    ]) {
      closed = false
      client.launch = async (_, __, issueId) => {
        expect(issueId).toBe('42')
        return {
          sessionId: 's',
          expiresAt: '',
          context: { ...context, ...change },
        }
      }
      const launch = scoped.launch('install')
      if (Object.keys(change).length) {
        await expect(launch).rejects.toThrow('ISSUE_PANEL_UNAVAILABLE')
        expect(closed).toBe(true)
      } else {
        expect((await launch).context).toEqual(context)
        expect(closed).toBe(false)
      }
    }
  })

  it('refuses an unknown, client-disabled or no-longer-approved requirement', () => {
    expect(
      negotiateCapabilities(
        { ...app, required: ['unknown.optional'] },
        approved,
      ),
    ).toBeNull()
    expect(negotiateCapabilities(app, approved, ['issues.read'])).toBeNull()
    expect(negotiateCapabilities(app, approved, [], ['data.put'])).toBeNull()
  })

  it('does not expose unavailable or undeclared grants or turn a single operation into a group grant', () => {
    const unavailable = ['ui.openAssistant']
    const effective = negotiateCapabilities(app, approved, unavailable)
    expect(effective).toEqual(['issues.read', 'data.put'])
    const grants = new Set(effective)
    expect(permitsOperation('issues.get', grants)).toBe(true)
    expect(permitsOperation('data.put', grants)).toBe(true)
    expect(permitsOperation('navigation.setLocation', grants)).toBe(true)
    for (const name of [
      'issues.update',
      'data.delete',
      'unknown.optional',
      'agents.invoke',
      'ui.openAssistant',
      'session.renew',
      '__proto__',
    ]) {
      expect(permitsOperation(name, grants)).toBe(false)
    }
    expect(permitsOperation('issues.get', grants, ['issues.get'])).toBe(false)
    expect(
      permitsOperation('issues.list', new Set(['issues.list']), [
        'issues.read',
      ]),
    ).toBe(false)
  })
})

describe('external approval boundary', () => {
  const params = {
    connection: 'orders',
    operation: 'edit',
    input: { order: 2 },
    idempotencyKey: 'request-2',
  }
  const challenge = {
    ...params,
    tool: 'orders__set',
    risks: { destructive: true },
    approvalRequired: true,
    challenge: 'signed',
  }
  const signal = new AbortController().signal
  it('refuses app-provided host decisions and discards a late confirmation', async () => {
    for (const field of ['hostApproval', 'hostRejection']) {
      await expect(
        invokeConnector(
          { ...params, [field]: 'signed' },
          async () => null,
          undefined,
          signal,
          () => true,
        ),
      ).rejects.toThrow('INVALID_REQUEST')
    }
    let active = true
    await expect(
      invokeConnector(
        params,
        async () => challenge,
        async () => {
          active = false
          return true
        },
        signal,
        () => active,
      ),
    ).rejects.toThrow('SESSION_EXPIRED')
  })
  it('authorizes only the exact requested operation and never forwards a challenge to the app', async () => {
    for (const approve of [true, false]) {
      const status = approve ? 'completed' : 'rejected'
      const result = await invokeConnector(
        params,
        async (body) => {
          if (!('hostApproval' in body || 'hostRejection' in body))
            return challenge
          expect(body).toEqual({
            ...params,
            [approve ? 'hostApproval' : 'hostRejection']: 'signed',
          })
          return { status }
        },
        async (review) => {
          expect(review).toEqual({
            connection: 'orders',
            operation: 'edit',
            input: params.input,
            tool: challenge.tool,
            risks: challenge.risks,
          })
          return approve
        },
        signal,
        () => true,
      )
      expect(result).toEqual({ status })
    }
  })
})
