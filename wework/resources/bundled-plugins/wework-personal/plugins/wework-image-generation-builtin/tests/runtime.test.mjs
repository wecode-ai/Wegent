import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { exampleConfig, resolveProvider } from '../mcp/config.mjs'
import { inspectTransparency } from '../mcp/transparency.mjs'

const PLUGIN = fileURLToPath(new URL('../', import.meta.url))
const { mcpServers } = JSON.parse(await readFile(new URL('../.mcp.json', import.meta.url), 'utf8'))
const imageServer = mcpServers['wework-image-generation-builtin']
const FIXTURE_KEY = 'image-fixture-secret-never-return'
const PROMPT = 'A small orange cat'
const STEP_TIMEOUT_MS = 5000
const execute = promisify(execFile)

function deferred() {
  let resolve
  let reject
  const promise = new Promise((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

async function bounded(promise, label, timeout = STEP_TIMEOUT_MS) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function pngBytes(
  scanlines,
  { width = 1, height = 1, color = 6, depth = 8, interlace = 0, before = [], after = [] } = {}
) {
  const chunk = (kind, data) => {
    const body = Buffer.concat([Buffer.from(kind), data])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([length, body, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = depth
  header[9] = color
  header[12] = interlace
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...before.map(([type, bytes]) => chunk(type, Buffer.from(bytes))),
    chunk('IDAT', deflateSync(Buffer.from(scanlines))),
    ...after.map(([type, bytes]) => chunk(type, Buffer.from(bytes))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const png = (red, green, blue, alpha = 255) => pngBytes([0, red, green, blue, alpha])
const RED = png(240, 30, 20)
const BLUE = png(20, 40, 240)
const TRANSPARENT = png(20, 40, 240, 0)
const MASK = png(255, 255, 255)
const imageResponse = (...images) => ({
  data: images.map(image => ({ b64_json: image.toString('base64') })),
})
const dataUrl = bytes => `data:image/png;base64,${bytes.toString('base64')}`

test('Transparency inspection counts decoded pixels and bounds malformed or unsupported images', () => {
  assert.deepEqual(inspectTransparency(BLUE, 'image/png'), {
    status: 'absent',
    width: 1,
    height: 1,
    transparent_pixels: 0,
    pixel_count: 1,
  })
  assert.deepEqual(inspectTransparency(TRANSPARENT, 'image/png'), {
    status: 'present',
    width: 1,
    height: 1,
    transparent_pixels: 1,
    pixel_count: 1,
  })
  // Fixed filtered bytes for the same 2x2 RGBA pixels: alpha values 255, 128, 0, 255.
  const filtered = [
    [0, 10, 20, 30, 255, 40, 50, 60, 128, 0, 15, 25, 35, 0, 60, 70, 80, 255],
    [1, 10, 20, 30, 255, 30, 30, 30, 129, 1, 15, 25, 35, 0, 45, 45, 45, 255],
    [2, 10, 20, 30, 255, 40, 50, 60, 128, 2, 5, 5, 5, 1, 20, 20, 20, 127],
    [3, 10, 20, 30, 255, 35, 40, 45, 1, 3, 10, 15, 20, 129, 33, 33, 33, 191],
    [4, 10, 20, 30, 255, 30, 30, 30, 129, 4, 5, 5, 5, 1, 20, 20, 20, 255],
  ]
  for (const raw of filtered)
    assert.deepEqual(inspectTransparency(pngBytes(raw, { width: 2, height: 2 }), 'image/png'), {
      status: 'present',
      width: 2,
      height: 2,
      transparent_pixels: 2,
      pixel_count: 4,
    })
  const palette = [
    ['PLTE', [255, 0, 0, 0, 255, 0, 0, 0, 255]],
    ['tRNS', [255, 128]],
  ]
  for (const [raw, options, transparent] of [
    [[0, 60, 255, 70, 0], { width: 2, color: 4 }, 1],
    [[0, 9, 10], { width: 2, color: 0, before: [['tRNS', [255, 9]]] }, 1],
    [[0, 12, 34, 56, 78, 90, 12], { width: 2, color: 2 }, 0],
    [
      [0, 12, 34, 56, 78, 90, 12],
      { width: 2, color: 2, before: [['tRNS', [0, 12, 0, 34, 0, 56]]] },
      1,
    ],
    [[0, 0, 1, 2], { width: 3, color: 3, before: palette }, 1],
    [[0, 0, 0, 0], { width: 3, color: 3, before: palette }, 0],
  ]) {
    const result = inspectTransparency(pngBytes(raw, options), 'image/png')
    assert.equal(result.status, transparent ? 'present' : 'absent')
    assert.equal(result.transparent_pixels, transparent)
    assert.equal(result.pixel_count, options.width)
  }
  const badCrc = Buffer.from(TRANSPARENT)
  badCrc[badCrc.length - 1] ^= 1
  for (const bytes of [
    badCrc,
    TRANSPARENT.subarray(0, -3),
    pngBytes([5, 0, 0, 0, 0]),
    pngBytes([0, 0, 0, 0]),
    pngBytes([0, 4], { color: 3, before: palette }),
    pngBytes([0, 0, 0, 0, 0], { after: [['PLTE', [0, 0, 0]]] }),
    pngBytes(Buffer.alloc(4096)),
  ])
    assert.equal(inspectTransparency(bytes, 'image/png').status, 'unverified')
  for (const [options, reason] of [
    [{ width: 20_000_001 }, 'pixel_limit'],
    [{ depth: 16 }, 'unsupported_png_bit_depth'],
    [{ interlace: 1 }, 'unsupported_png_interlace'],
    [{ before: [['acTL', [0, 0, 0, 1, 0, 0, 0, 0]]] }, 'animated_png'],
  ])
    assert.equal(
      inspectTransparency(pngBytes([0, 0, 0, 0, 0], options), 'image/png').reason,
      reason
    )
  assert.equal(inspectTransparency(Buffer.from([255, 216, 255]), 'image/jpeg').status, 'absent')
  for (const mime of ['image/webp', 'image/gif'])
    assert.equal(inspectTransparency(TRANSPARENT, mime).status, 'unverified')
})

function testEnvironment(directory) {
  const allowed = new Set([
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
  ])
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name))),
    HOME: directory,
    USERPROFILE: directory,
    TEST_IMAGE_KEY: FIXTURE_KEY,
    OPENAI_API_KEY: FIXTURE_KEY,
  }
}

class StdioClient {
  constructor(configFile, directory) {
    this.sequence = 0
    this.pending = new Map()
    this.stderr = ''
    this.exited = deferred()
    this.process = spawn(
      imageServer.command === 'node' ? process.execPath : imageServer.command,
      imageServer.args,
      {
        cwd: PLUGIN,
        env: { ...testEnvironment(directory), WEWORK_IMAGE_CONFIG: configFile },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    )
    const failPending = error => {
      for (const pending of this.pending.values()) pending.reject(error)
    }
    this.output = createInterface({ input: this.process.stdout, crlfDelay: Infinity })
    this.output.on('line', line => {
      try {
        const message = JSON.parse(line)
        if (!Object.hasOwn(message, 'id')) return
        const pending = this.pending.get(message.id)
        assert.ok(pending, 'MCP returned an unexpected request ID')
        pending.resolve(message)
      } catch (error) {
        failPending(error)
      }
    })
    this.process.stderr.setEncoding('utf8')
    this.process.stderr.on('data', chunk => {
      this.stderr += chunk
    })
    this.process.once('error', error => {
      failPending(error)
      this.exited.resolve({ error })
    })
    this.process.once('exit', (code, signal) => {
      failPending(new Error('MCP process exited before replying'))
      this.exited.resolve({ code, signal })
    })
  }

  send(method, params, notification = false) {
    const message = { jsonrpc: '2.0', method, params }
    if (notification) {
      this.process.stdin.write(`${JSON.stringify(message)}\n`)
      return
    }
    message.id = ++this.sequence
    const pending = deferred()
    this.pending.set(message.id, pending)
    const result = bounded(pending.promise, `MCP ${method} did not reply`)
      .then(response => {
        assert.equal(response.error, undefined, 'MCP returned a protocol error')
        return response.result
      })
      .finally(() => this.pending.delete(message.id))
    // A caller may first await the HTTP request event before awaiting this result.
    void result.catch(() => {})
    this.process.stdin.write(`${JSON.stringify(message)}\n`)
    return { id: message.id, result }
  }

  async request(method, params = {}) {
    return this.send(method, params).result
  }

  async call(name, args = {}) {
    return StdioClient.toolResult(await this.request('tools/call', { name, arguments: args }))
  }

  static toolResult(result) {
    assert.ok(result.content.length > 0)
    assert.ok(
      result.content.every(item => item.type === 'text'),
      'Return paths, not MCP image blocks'
    )
    return JSON.parse(result.content[0].text)
  }

  async close() {
    this.process.stdin.end()
    try {
      const exit = await bounded(this.exited.promise, 'MCP did not exit after stdin EOF', 3000)
      assert.equal(exit.error, undefined)
      assert.equal(exit.code, 0, 'MCP must exit cleanly after stdin EOF')
    } finally {
      if (this.process.exitCode === null) {
        this.process.kill('SIGKILL')
        await bounded(this.exited.promise, 'MCP did not stop during cleanup', 1000)
      }
      this.output.close()
      assert.equal(this.stderr.includes(FIXTURE_KEY), false)
    }
  }
}

function cli(t, fixture, operation, args, environment = {}) {
  const child = spawn(
    process.execPath,
    [path.join(PLUGIN, 'scripts/image-generation.mjs'), operation],
    {
      cwd: PLUGIN,
      env: {
        ...testEnvironment(fixture.root),
        WEWORK_IMAGE_CONFIG: fixture.configFile,
        ...environment,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  let stdout = ''
  let stderr = ''
  const exited = deferred()
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk
  })
  child.once('error', error => exited.reject(error))
  child.once('close', (code, signal) => exited.resolve({ code, signal }))
  child.stdin.end(args === undefined ? '' : JSON.stringify(args))
  const result = bounded(exited.promise, `CLI ${operation} did not finish`).then(exit => {
    assert.equal(exit.signal, null, 'CLI must handle cancellation and return its result')
    for (const output of [stdout, stderr]) {
      assert.equal(output.includes(FIXTURE_KEY), false)
      if (environment.WEGENT_SKILL_USER_NAME) {
        assert.equal(output.includes(environment.WEGENT_SKILL_USER_NAME), false)
        assert.equal(
          output.includes(JSON.stringify(environment.WEGENT_SKILL_USER_NAME).slice(1, -1)),
          false
        )
      }
    }
    return { ...exit, value: JSON.parse(stdout) }
  })
  void result.catch(() => {})
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await bounded(exited.promise, 'CLI did not stop during cleanup', 1000)
  })
  return { process: child, result }
}

async function fixture(t, { adapter = 'openai-images', provider = {} } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'builtin-image-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const requests = []
  const sockets = new Set()
  const state = { respond: () => [200, imageResponse(RED)], failure: undefined }
  const server = createServer((request, response) => {
    void (async () => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const recorded = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
        response,
      }
      requests.push(recorded)
      const reply = await state.respond(recorded)
      if (!reply) return
      const [status, value] = reply
      const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
      response.writeHead(status, {
        'Content-Type': Buffer.isBuffer(value) ? 'image/png' : 'application/json',
        'Content-Length': body.length,
      })
      response.end(body)
    })().catch(error => {
      state.failure = error
      response.destroy()
    })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await bounded(
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    }),
    'Model HTTP fixture did not start'
  )
  t.after(async () => {
    const stopped = new Promise(resolve => server.close(resolve))
    for (const socket of sockets) socket.destroy()
    await bounded(stopped, 'Model HTTP fixture did not stop')
    assert.equal(state.failure, undefined)
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  const configFile = path.join(root, 'private-config.json')
  const config = {
    version: 1,
    default_provider: 'test',
    providers: {
      test: {
        adapter,
        model: 'image-test',
        base_url: baseUrl,
        api_key_env: 'TEST_IMAGE_KEY',
        defaults: {},
        ...provider,
      },
    },
  }
  const saveConfig = () => writeFile(configFile, JSON.stringify(config), { mode: 0o600 })
  await saveConfig()
  const originals = [path.join(root, 'first reference.png'), path.join(root, 'second.png')]
  await Promise.all(originals.map((filename, index) => writeFile(filename, [RED, BLUE][index])))
  const mask = path.join(root, 'mask.png')
  await writeFile(mask, MASK)
  const client = new StdioClient(configFile, root)
  t.after(() => client.close())
  const initialized = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'builtin-image-contract', version: '1' },
  })
  assert.ok(initialized.capabilities.tools)
  client.send('notifications/initialized', {}, true)
  const output = path.join(root, 'rendered images')
  return {
    root,
    client,
    config,
    configFile,
    saveConfig,
    requests,
    originals,
    mask,
    baseUrl,
    output,
    respond: handler => {
      state.respond = handler
    },
    args: overrides => ({ prompt: PROMPT, output_directory: output, ...overrides }),
  }
}

async function saved(result, expected, directory, prompt = PROMPT, source = 'request') {
  assert.equal(result.generation_state, 'completed')
  assert.equal(result.images.length, 1)
  const filename = result.images[0].path
  assert.ok(path.isAbsolute(filename))
  assert.equal(path.dirname(filename), directory)
  assert.deepEqual(await readFile(filename), expected)
  assert.equal(result.images[0].prompt, prompt)
  assert.equal(result.images[0].prompt_source, source)
  const markdown = /^!\[Generated image\]\(<([^>\r\n]+)> "([^"\r\n]*)"\)$/.exec(
    result.images[0].markdown
  )
  assert.ok(markdown, 'Saved images include one complete standard Markdown image')
  assert.equal(fileURLToPath(markdown[1]), filename)
  assert.equal(JSON.stringify(result).includes(FIXTURE_KEY), false)
  return filename
}

test(
  'OpenAI stdio generation and ordered multipart edits preserve originals and output files',
  { timeout: 15000 },
  async t => {
    const f = await fixture(t, {
      provider: { defaults: { background: 'opaque', output_format: 'jpeg', quality: 'high' } },
    })
    const listed = await f.client.request('tools/list')
    assert.deepEqual(
      new Set(listed.tools.map(tool => tool.name)),
      new Set(['generate_image', 'edit_image', 'image_generation_config'])
    )
    const output = path.join(
      f.root,
      process.platform === 'win32'
        ? 'rendered images %20 #'
        : 'rendered images %20 <#> \\ "line\nnext'
    )
    const revisedPrompt = 'An "orange" cat & <sunlight>\\window\nsecond line\r\nlast\tframe'
    f.respond(() => [
      200,
      { data: [{ ...imageResponse(RED).data[0], revised_prompt: revisedPrompt }] },
    ])
    const generated = await f.client.call(
      'generate_image',
      f.args({ output_directory: output, options: { size: '1024x1024', n: 1 } })
    )
    assert.equal(generated.status, 'completed')
    const first = await saved(generated, RED, output, revisedPrompt, 'provider_revised')
    assert.ok(
      generated.images[0].markdown.endsWith(
        ' "An &quot;orange&quot; cat &amp; &lt;sunlight&gt;&#92;window&#10;second line&#13;&#10;last&#9;frame")'
      )
    )
    f.respond(() => [200, imageResponse(TRANSPARENT)])
    const references = [...f.originals]
    if (process.platform !== 'win32') {
      references[0] = path.join(f.root, 'reference-link.png')
      await symlink(f.originals[0], references[0])
    }
    const edited = await f.client.call(
      'edit_image',
      f.args({
        provider: 'test',
        output_directory: output,
        images: references,
        mask: f.mask,
        options: {
          size: '1024x1024',
          input_fidelity: 'high',
          background: 'transparent',
          output_format: 'png',
        },
      })
    )
    assert.equal(edited.status, 'completed')
    const second = await saved(edited, TRANSPARENT, output)
    assert.equal(edited.images[0].transparency.status, 'present')
    assert.equal(edited.images[0].transparency.transparent_pixels, 1)
    assert.ok(edited.images[0].markdown.endsWith(` "${PROMPT}")`))
    assert.notEqual(first, second)
    assert.deepEqual(await readFile(first), RED)
    assert.deepEqual(await Promise.all(f.originals.map(filename => readFile(filename))), [
      RED,
      BLUE,
    ])
    assert.deepEqual(await readFile(f.mask), MASK)
    assert.equal(f.requests.length, 2)
    const [generate, edit] = f.requests
    assert.equal(generate.path, '/v1/images/generations')
    assert.equal(generate.headers.authorization, `Bearer ${FIXTURE_KEY}`)
    assert.deepEqual(JSON.parse(generate.body), {
      model: 'image-test',
      prompt: PROMPT,
      size: '1024x1024',
      n: 1,
      background: 'opaque',
      output_format: 'jpeg',
      quality: 'high',
    })
    assert.equal(edit.path, '/v1/images/edits')
    const form = await new Response(edit.body, {
      headers: { 'Content-Type': edit.headers['content-type'] },
    }).formData()
    const images = form.getAll('image[]')
    assert.deepEqual(
      await Promise.all(images.map(async image => Buffer.from(await image.arrayBuffer()))),
      [RED, BLUE]
    )
    assert.ok(images.every(image => image.type === 'image/png'))
    assert.deepEqual(Buffer.from(await form.get('mask').arrayBuffer()), MASK)
    assert.equal(form.get('model'), 'image-test')
    assert.equal(form.get('prompt'), PROMPT)
    assert.equal(form.get('input_fidelity'), 'high')
    assert.equal(form.get('background'), 'transparent')
    assert.equal(form.get('output_format'), 'png')
    assert.equal(form.get('quality'), 'high')
    f.respond(() => [200, imageResponse(BLUE)])
    const opaque = await f.client.call(
      'edit_image',
      f.args({
        images: f.originals,
        options: { background: 'transparent', output_format: 'png' },
      })
    )
    assert.equal(opaque.status, 'partial')
    assert.equal(opaque.error.code, 'transparency_not_confirmed')
    await saved(opaque, BLUE, f.output)
    assert.equal(opaque.images[0].transparency.status, 'absent')
    assert.equal(f.requests.length, 3, 'An opaque image must not cause a second model submission')
  }
)

test(
  'Task CLI preserves image protocols and binds only the current task identity without leaking it',
  { timeout: 15000 },
  async t => {
    const f = await fixture(t, {
      provider: {
        auth: 'none',
        headers: { 'x-task-user': '${user.email}' },
        header_env: { 'X-Task-User': 'WEGENT_SKILL_USER_NAME' },
      },
    })
    const osIdentity = {
      USER: 'SYNTHETIC-OS-USER',
      LOGNAME: 'SYNTHETIC-OS-LOGNAME',
      USERNAME: 'SYNTHETIC-OS-USERNAME',
    }
    const unavailable = await cli(t, f, 'config', undefined, osIdentity).result
    assert.equal(unavailable.code, 0)
    assert.equal(unavailable.value.providers[0].configured, false)
    assert.equal(unavailable.value.providers[0].requires_task_identity, true)
    const missing = await cli(t, f, 'generate', f.args(), osIdentity).result
    assert.equal(missing.code, 1)
    assert.equal(missing.value.error.code, 'identity_required')
    assert.equal(missing.value.generation_state, 'not_started')
    assert.equal(f.requests.length, 0)

    const firstIdentity = { ...osIdentity, WEGENT_SKILL_USER_NAME: 'SYNTHETIC-TASK-ALICE' }
    const configured = await cli(t, f, 'config', undefined, firstIdentity).result
    assert.equal(configured.code, 0)
    assert.equal(configured.value.providers[0].configured, true)
    const generated = await cli(
      t,
      f,
      'generate',
      f.args({ options: { size: '1024x1024' } }),
      firstIdentity
    ).result
    assert.equal(generated.code, 0)
    await saved(generated.value, RED, f.output)
    assert.equal(f.requests[0].headers['x-task-user'], firstIdentity.WEGENT_SKILL_USER_NAME)
    assert.equal(f.requests[0].headers.authorization, undefined)
    assert.deepEqual(JSON.parse(f.requests[0].body), {
      model: 'image-test',
      prompt: PROMPT,
      size: '1024x1024',
    })
    f.respond(() => [200, imageResponse(BLUE)])
    const secondIdentity = { ...osIdentity, WEGENT_SKILL_USER_NAME: 'SYNTHETIC-TASK-BOB' }
    const edited = await cli(
      t,
      f,
      'edit',
      f.args({ images: f.originals, mask: f.mask }),
      secondIdentity
    ).result
    assert.equal(edited.code, 0)
    await saved(edited.value, BLUE, f.output)
    assert.equal(f.requests[1].headers['x-task-user'], secondIdentity.WEGENT_SKILL_USER_NAME)
    assert.equal(f.requests[1].path, '/v1/images/edits')
    const form = await new Response(f.requests[1].body, {
      headers: { 'Content-Type': f.requests[1].headers['content-type'] },
    }).formData()
    assert.deepEqual(
      await Promise.all(
        form.getAll('image[]').map(async image => Buffer.from(await image.arrayBuffer()))
      ),
      [RED, BLUE]
    )
    assert.deepEqual(Buffer.from(await form.get('mask').arrayBuffer()), MASK)

    f.config.providers.test.header_env = {}
    for (const reference of [
      '${task_data.user.name}',
      '${task_data.user.user_name}',
      '${user.name}',
      '${user.user_name}',
      '{{user.name}}',
    ]) {
      f.config.providers.test.headers = { 'X-Task-User': reference }
      await f.saveConfig()
      const before = f.requests.length
      const missing = await cli(t, f, 'generate', f.args(), osIdentity).result
      assert.equal(missing.code, 1)
      assert.equal(missing.value.error.code, 'identity_required')
      assert.equal(
        f.requests.length,
        before,
        'A header reference requires task identity before HTTP'
      )
      const result = await cli(t, f, 'generate', f.args(), firstIdentity).result
      assert.equal(result.code, 0)
      assert.equal(f.requests.at(-1).headers['x-task-user'], firstIdentity.WEGENT_SKILL_USER_NAME)
    }
    const count = f.requests.length
    for (const [headers, identity, code] of [
      [{ 'X-Task-User': '${task_data.user.name}' }, osIdentity, 'identity_required'],
      [{ 'X-Task-User': '${user.email}' }, firstIdentity, 'invalid_config'],
      [
        { 'X-Task-User': '${user.name}' },
        { WEGENT_SKILL_USER_NAME: 'SYNTHETIC\r\nX-Injected: true' },
        'invalid_config',
      ],
    ]) {
      f.config.providers.test.headers = headers
      await f.saveConfig()
      const result = await cli(t, f, 'generate', f.args(), identity).result
      assert.equal(result.code, 1)
      assert.equal(result.value.error.code, code)
      assert.equal(result.value.generation_state, 'not_started')
      assert.equal(f.requests.length, count, 'Invalid or absent task identity must not send HTTP')
    }
  }
)

test(
  'Seedream generation and edits map counts and preserve single and multiple references',
  { timeout: 15000 },
  async t => {
    const f = await fixture(t, { adapter: 'seedream' })
    f.respond(() => [200, { data: [{ ...imageResponse(RED).data[0], revised_prompt: '  ' }] }])
    const generated = await f.client.call(
      'generate_image',
      f.args({ options: { n: 2, size: '2048x2048' } })
    )
    assert.equal(generated.status, 'completed')
    await saved(generated, RED, f.output)
    const revisedPrompt = 'A cat with the reference colors'
    f.respond(() => [200, { data: [{ ...imageResponse(RED).data[0], revisedPrompt }] }])
    for (const images of [f.originals.slice(0, 1), f.originals]) {
      const result = await f.client.call('edit_image', f.args({ images }))
      assert.equal(result.status, 'completed')
      await saved(result, RED, f.output, revisedPrompt, 'provider_revised')
    }
    assert.equal(f.requests.length, 3)
    assert.ok(f.requests.every(request => request.path === '/v1/images/generations'))
    const bodies = f.requests.map(request => JSON.parse(request.body))
    assert.equal(bodies[0].sequential_image_generation, 'auto')
    assert.deepEqual(bodies[0].sequential_image_generation_options, { max_images: 2 })
    assert.equal(Object.hasOwn(bodies[0], 'n'), false)
    assert.equal(bodies[0].size, '2048x2048')
    assert.equal(bodies[1].image, dataUrl(RED))
    assert.deepEqual(bodies[2].image, [dataUrl(RED), dataUrl(BLUE)])
  }
)

test('MiniMax H3 generates once and rejects unsupported operations before billing', async t => {
  const profile = exampleConfig.providers['minimax-h3']
  const f = await fixture(t, {
    adapter: profile.adapter,
    provider: { model: profile.model, defaults: profile.defaults },
  })
  const resolved = await resolveProvider({
    default_provider: 'test',
    providers: { test: { ...profile, auth: 'none', timeout_seconds: 180 } },
  })
  assert.equal(resolved.timeout_seconds, 600)

  const generated = await f.client.call('generate_image', f.args({ options: { n: 2 } }))
  assert.equal(generated.status, 'completed')
  await saved(generated, RED, f.output)
  assert.equal(f.requests[0].path, '/v1/images/generations')
  assert.deepEqual(JSON.parse(f.requests[0].body), { model: profile.model, prompt: PROMPT, n: 2 })

  const edited = await f.client.call('edit_image', f.args({ images: f.originals }))
  assert.equal(edited.error.code, 'unsupported_operation')
  const excess = await f.client.call('generate_image', f.args({ options: { n: 11 } }))
  assert.equal(excess.error.code, 'invalid_request')
  assert.equal(f.requests.length, 1)

  f.respond(() => [503, {}])
  const failed = await f.client.call('generate_image', f.args())
  assert.equal(failed.error.code, 'generation_http_error')
  assert.equal(f.requests.length, 2)
})

test(
  'Custom JSON mappings preserve input types and normalize nested image results',
  { timeout: 15000 },
  async t => {
    const mapping = {
      generate: {
        path: '/render',
        body: {
          engine: '{{model}}',
          text: '{{prompt}}',
          config: '{{options}}',
          optional_mask: '{{mask}}',
        },
      },
      edit: {
        path: '/render',
        body: {
          engine: '{{model}}',
          text: '{{prompt}}',
          inputs: '{{images}}',
          first: '{{image}}',
          mask: '{{mask}}',
          config: '{{options}}',
          background: '{{background}}',
          output_format: '{{output_format}}',
          quality: '{{quality}}',
        },
      },
      response: {
        items: 'result.images',
        b64: 'bytes',
        url: 'download',
        revised_prompt: 'metadata.actual_prompt',
      },
    }
    const f = await fixture(t, {
      adapter: 'json',
      provider: {
        mapping,
        defaults: { background: 'opaque', output_format: 'jpeg', quality: 'high' },
      },
    })
    const revisedPrompt = 'A blue cat composed from the requested references'
    f.respond(() => [
      200,
      {
        result: {
          images: [
            { bytes: TRANSPARENT.toString('base64'), metadata: { actual_prompt: revisedPrompt } },
          ],
        },
      },
    ])
    for (const [tool, args] of [
      ['generate_image', { options: { n: 1 } }],
      [
        'edit_image',
        {
          images: f.originals,
          mask: f.mask,
          options: { size: '1024x1024', background: 'transparent', output_format: 'png' },
        },
      ],
    ]) {
      const result = await f.client.call(tool, f.args(args))
      assert.equal(result.status, 'completed')
      await saved(result, TRANSPARENT, f.output, revisedPrompt, 'provider_revised')
      if (tool === 'edit_image') assert.equal(result.images[0].transparency.status, 'present')
      else assert.equal(Object.hasOwn(result.images[0], 'transparency'), false)
    }
    assert.equal(f.requests.length, 2)
    assert.ok(f.requests.every(request => request.path === '/v1/render'))
    const [generate, edit] = f.requests.map(request => JSON.parse(request.body))
    assert.deepEqual(generate, {
      engine: 'image-test',
      text: PROMPT,
      config: { n: 1, background: 'opaque', output_format: 'jpeg', quality: 'high' },
    })
    assert.deepEqual(edit.inputs, [dataUrl(RED), dataUrl(BLUE)])
    assert.equal(edit.first, dataUrl(RED))
    assert.equal(edit.mask, dataUrl(MASK))
    assert.deepEqual(edit.config, {
      size: '1024x1024',
      background: 'transparent',
      output_format: 'png',
      quality: 'high',
    })
    assert.equal(edit.background, 'transparent')
    assert.equal(edit.output_format, 'png')
    assert.equal(edit.quality, 'high')
  }
)

test(
  'HTTP rejection makes one POST and exposes neither response body nor credentials',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t)
    const marker = 'private-upstream-response-must-not-be-returned'
    f.respond(() => [422, { error: { message: `${marker} ${FIXTURE_KEY}` } }])
    const result = await f.client.call('generate_image', f.args())
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.images, [])
    assert.equal(result.error.code, 'generation_http_error')
    assert.match(result.error.message, /422/)
    assert.equal(JSON.stringify(result).includes(marker), false)
    assert.equal(JSON.stringify(result).includes(FIXTURE_KEY), false)
    assert.equal(f.requests.length, 1)
  }
)

test(
  'Partial results retain a signed-URL image without forwarding provider credentials',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t)
    f.respond(request =>
      request.method === 'GET'
        ? [200, RED]
        : [
            200,
            {
              data: [
                {
                  url: `${f.baseUrl}/cat.png?signature=fixture`,
                  revised_prompt: 'A signed-URL cat',
                },
                { b64_json: Buffer.from('not an image').toString('base64') },
              ],
            },
          ]
    )
    const result = await f.client.call('generate_image', f.args({ options: { n: 2 } }))
    assert.equal(result.status, 'partial')
    assert.ok(result.error)
    await saved(result, RED, f.output, 'A signed-URL cat', 'provider_revised')
    assert.equal(f.requests.filter(request => request.method === 'POST').length, 1)
    const downloads = f.requests.filter(request => request.method === 'GET')
    assert.equal(downloads.length, 1)
    assert.equal(new URL(downloads[0].path, f.baseUrl).search, '?signature=fixture')
    assert.equal(downloads[0].headers.authorization, undefined)

    const other = await fixture(t)
    f.respond(() => [200, { data: [{ url: `${other.baseUrl}/private-control` }] }])
    const blocked = await f.client.call('generate_image', f.args())
    assert.equal(blocked.status, 'failed')
    assert.equal(blocked.error.code, 'image_save_failed')
    assert.match(blocked.error.message, /category invalid_image/)
    assert.equal(other.requests.length, 0, 'Provider URLs cannot target another loopback service')
  }
)

test(
  'Cancellation closes the real in-flight HTTP request without resubmitting',
  { timeout: 15000 },
  async t => {
    if (process.platform !== 'win32') {
      const f = await fixture(t)
      const fifo = path.join(f.root, 'unwritten-input.png')
      const linkedFifo = path.join(f.root, 'linked-input.png')
      await execute('mkfifo', [fifo], { timeout: STEP_TIMEOUT_MS })
      await symlink(fifo, linkedFifo)
      for (const input of [
        { images: [fifo] },
        { images: [linkedFifo] },
        { images: f.originals, mask: fifo },
      ]) {
        const result = await f.client.call('edit_image', f.args(input))
        assert.equal(result.status, 'failed')
        assert.equal(result.error.code, 'invalid_image')
        assert.equal(result.generation_state, 'not_started')
        assert.deepEqual(result.images, [])
      }
      const completed = await cli(t, f, 'edit', f.args({ images: [fifo] })).result
      assert.equal(completed.code, 1)
      assert.equal(completed.value.error.code, 'invalid_image')
      assert.equal(completed.value.generation_state, 'not_started')
      const aborted = await execute(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { runImage } from ${JSON.stringify(new URL('../mcp/engine.mjs', import.meta.url).href)};
          const controller = new AbortController();
          controller.abort();
          process.stdout.write(JSON.stringify(await runImage('edit', ${JSON.stringify(f.args({ images: [fifo] }))}, controller.signal)));`,
        ],
        {
          env: { ...testEnvironment(f.root), WEWORK_IMAGE_CONFIG: f.configFile },
          timeout: STEP_TIMEOUT_MS,
        }
      )
      const cancelled = JSON.parse(aborted.stdout)
      assert.equal(cancelled.status, 'failed')
      assert.equal(cancelled.error.code, 'cancelled')
      assert.equal(cancelled.generation_state, 'not_started')
      assert.equal(f.requests.length, 0, 'Special input files must never reach the provider')
      // EOF and natural CLI exit must not leave an fs.open worker waiting for a FIFO writer.
      await f.client.close()
    }
    for (const transport of ['mcp', 'cli']) {
      const f = await fixture(t)
      const received = deferred()
      const disconnected = deferred()
      f.respond(request => {
        request.response.once('close', () => disconnected.resolve())
        received.resolve()
        return undefined
      })
      const pending =
        transport === 'mcp'
          ? f.client.send('tools/call', { name: 'generate_image', arguments: f.args() })
          : cli(t, f, 'generate', f.args())
      await bounded(received.promise, 'Provider did not receive the image POST')
      if (transport === 'mcp')
        f.client.send(
          'notifications/cancelled',
          { requestId: pending.id, reason: 'User cancelled' },
          true
        )
      else assert.equal(pending.process.kill('SIGTERM'), true)
      const completed = await pending.result
      if (transport === 'cli') assert.equal(completed.code, 1)
      const result = transport === 'mcp' ? StdioClient.toolResult(completed) : completed.value
      assert.equal(result.status, 'failed')
      assert.equal(result.generation_state, 'unknown')
      assert.equal(result.error.code, 'cancelled')
      assert.deepEqual(result.images, [])
      await bounded(disconnected.promise, 'Cancelled provider request remained connected')
      assert.ok((await f.client.request('tools/list')).tools)
      await f.client.close()
      assert.equal(f.requests.length, 1)
    }
  }
)

test(
  'Configuration readiness redacts secret files and reloads settings without restarting MCP',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t)
    const keyFile = path.join(f.root, 'provider-secret.txt')
    f.config.providers.test.api_key_file = keyFile
    await f.saveConfig()
    const unavailable = await f.client.call('image_generation_config')
    assert.equal(unavailable.providers[0].configured, false)
    assert.equal(unavailable.providers[0].error.reason, 'credential_file_unavailable')
    assert.match(unavailable.providers[0].error.message, /locally/)
    assert.equal(JSON.stringify(unavailable).includes(keyFile), false)
    await writeFile(keyFile, FIXTURE_KEY, { mode: 0o600 })
    const status = await f.client.call('image_generation_config')
    assert.equal(status.default_provider, 'test')
    assert.equal(status.providers[0].configured, true)
    assert.equal(JSON.stringify(status).includes(FIXTURE_KEY), false)
    assert.equal(JSON.stringify(status).includes(keyFile), false)
    const misplaced = await f.client.call('generate_image', f.args({ size: FIXTURE_KEY }))
    assert.equal(misplaced.generation_state, 'not_started')
    assert.equal(misplaced.error.code, 'invalid_request')
    assert.match(misplaced.error.message, /"options":\{"size":/)
    assert.equal(JSON.stringify(misplaced).includes(FIXTURE_KEY), false)
    assert.equal(f.requests.length, 0)
    f.config.providers.test.model = 'reloaded-image-model'
    f.config.providers.test.defaults = { size: '1024x1024' }
    await f.saveConfig()
    const result = await f.client.call('generate_image', f.args())
    assert.equal(result.status, 'completed')
    await saved(result, RED, f.output)
    assert.equal(f.requests.length, 1)
    assert.equal(f.requests[0].headers.authorization, `Bearer ${FIXTURE_KEY}`)
    const body = JSON.parse(f.requests[0].body)
    assert.equal(body.model, 'reloaded-image-model')
    assert.equal(body.size, '1024x1024')

    await rm(f.configFile)
    for (const [tool, args] of [
      ['image_generation_config', {}],
      ['generate_image', f.args()],
    ]) {
      const missing = await f.client.call(tool, args)
      assert.equal(missing.status, 'failed')
      assert.equal(missing.error.code, 'configuration_required')
    }
    assert.equal(f.requests.length, 1, 'Missing explicit settings must not use public defaults')
  }
)
