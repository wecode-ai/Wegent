import assert from 'node:assert/strict'
import {
  appendFile,
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises'
import { connect } from 'node:net'
import { basename, isAbsolute, join, relative } from 'node:path'
import { processIsAlive } from '../process-lifecycle.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { waitForBundledMarketplaceRegistration } from '../modules/plugin-flows.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  IMAGE_ARTIFACT_BASE64,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForRuntimePaneReadyToSend } from '../modules/streaming-text-fixture.mjs'
import { waitForValue } from '../modules/wait.mjs'

const PREFIX = 'WEWORK_OPENAI_IMAGES'
const MODEL = 'openai-images-conversation'
const PROVIDER = 'openai-images-fixture'
const API_KEY = 'openai-images-protocol-fixture-key'
const IMAGE_MODEL = 'gpt-image-1.5'
const PLUGIN_PROVIDER = 'e2e-image-adapter'
const PLUGIN_MODEL = 'adapter-default-image-model'
const PHASES = ['generate', 'edit', 'unknown', 'plugin-generate', 'plugin-edit', 'plugin-failure']
const REQUEST_SIZE = '1024x1024'
// Keep simulated model output small; original-byte transport and actual decoded
// dimensions are asserted separately from the requested provider size.
const PNG = Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64')
const prompt = phase => `${PREFIX}_${phase}: draw or edit the requested verification image`
const completed = phase => `${PREFIX}_${phase}_DONE`
const referenceAlt = phase => `${PREFIX}_${phase}_REFERENCE`
const usesPlugin = phase => phase.startsWith('plugin-')
const isFailure = phase => phase === 'unknown' || phase === 'plugin-failure'

async function portIsClosed(baseUrl) {
  const { hostname, port } = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port) })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve(true)
      else reject(error)
    })
    socket.setTimeout(1_000, () => socket.destroy(new Error('Adapter port probe timed out')))
  })
}

async function multipartParts(request) {
  const contentType = request.headers['content-type'] ?? ''
  assert.match(contentType, /^multipart\/form-data;/)
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/.exec(contentType)
  assert.ok(boundary, 'The real edit request did not declare its multipart boundary')
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
    .toString('latin1')
    .split(`--${boundary[1] ?? boundary[2]}`)
    .slice(1, -1)
    .map(part => {
      assert.ok(part.startsWith('\r\n') && part.endsWith('\r\n'))
      const separator = part.indexOf('\r\n\r\n')
      assert.ok(separator > 0, 'The multipart part did not contain headers')
      const header = part.slice(2, separator)
      const name = /\bname="([^"]+)"/.exec(header)?.[1]
      const filename = /\bfilename="([^"]+)"/.exec(header)?.[1]
      assert.ok(name, 'The multipart part did not have a field name')
      return { name, filename, bytes: Buffer.from(part.slice(separator + 4, -2), 'latin1') }
    })
}

/** Only conversation/image model services are simulated. Native MCP discovery,
 * plugin process discovery/handshake/lifecycle, HTTP transport, original-file reads,
 * artifact saving and Electron galleries are real.
 */
export function createDesktopScenario({
  electronUserDataDirectory,
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let phase = 'generate'
  let generated
  let edited
  let pluginGenerated
  let pluginEdited
  let pluginHome
  let modelFailure
  const settled = new Set()
  const imageRequests = []
  const adapterProcesses = new Map()
  const lifecycleDirectory = join(electronUserDataDirectory, 'image-adapter-processes')
  const reference = join(workspacePath, 'openai-images-reference.png')

  async function savedImage(body, callId) {
    const output = JSON.parse(readMcpToolOutput(body, callId))
    assert.equal(output.provider, usesPlugin(phase) ? PLUGIN_PROVIDER : 'openai')
    assert.equal(output.model, usesPlugin(phase) ? PLUGIN_MODEL : IMAGE_MODEL)
    assert.equal(output.images?.length, 1, 'The real Images tool did not save exactly one result')
    const image = output.images[0]
    const within = relative(await realpath(workspacePath), await realpath(image.absolute_path))
    assert.ok(within && !within.startsWith('..') && !isAbsolute(within))
    assert.equal(image.mime_type, 'image/png')
    assert.equal(image.width, 10)
    assert.equal(image.height, 10)
    assert.deepEqual(await readFile(image.absolute_path), PNG)
    assert.equal(image.relative_path.replaceAll('\\', '/'), within.replaceAll('\\', '/'))
    assert.ok(!JSON.stringify(output).includes(IMAGE_ARTIFACT_BASE64))
    return image
  }

  async function verifyAdapterRequest(request) {
    const adapterPid = request.headers['x-wework-image-adapter']
    if (!usesPlugin(phase)) {
      assert.equal(adapterPid, undefined, 'The default provider unexpectedly used the plugin')
      return
    }
    assert.match(adapterPid ?? '', /^[1-9]\d*$/, 'The explicit provider bypassed its adapter')
    const record = JSON.parse(
      await readFile(join(lifecycleDirectory, `${adapterPid}.json`), 'utf8')
    )
    assert.equal(record.pid, Number(adapterPid))
    process.kill(record.pid, 0)
    assert.equal(adapterProcesses.has(phase), false, 'The host retried a plugin image operation')
    assert.ok(
      [...adapterProcesses.values()].every(previous => previous.pid !== record.pid),
      'Each tool call must launch a fresh adapter process'
    )
    adapterProcesses.set(phase, record)
  }

  async function verifyAdapterReaped() {
    const record = adapterProcesses.get(phase)
    assert.ok(record, 'No real adapter process handled the explicit plugin request')
    await waitForValue(
      async () => {
        let pidExists = true
        try {
          process.kill(record.pid, 0)
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
          pidExists = false
        }
        const running = pidExists && processIsAlive(record.pid)
        return {
          pidExists,
          running,
          portClosed: running ? null : await portIsClosed(record.baseUrl),
        }
      },
      state => !state.pidExists && state.portClosed,
      `The ${phase} adapter was not reaped or still has a listening port: ${JSON.stringify(record)}`,
      uiTimeoutMs
    )
  }

  async function verifyMessageImages(control) {
    const message = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]:has([data-testid="assistant-markdown-image"][alt=${JSON.stringify(referenceAlt(phase))}])`
    const images = `${message} img`
    const unresolved = `${message} :is([data-testid="generated-image-loading"], [data-testid="generated-image-error"], [data-testid="assistant-markdown-image-loading"], [data-testid="assistant-markdown-image-error"])`
    await waitForValue(
      async () => {
        if (modelFailure) throw modelFailure
        return {
          images: JSON.parse(await control.command('getImageLoadState', images)),
          unresolved: Number(await control.command('getElementCount', unresolved)),
        }
      },
      state =>
        state.unresolved === 0 &&
        state.images.length === (isFailure(phase) ? 1 : 2) &&
        state.images.every(
          image =>
            image.complete &&
            image.naturalWidth === 10 &&
            image.naturalHeight === 10 &&
            image.sourceProtocol === 'blob:'
        ),
      `The ${phase} message must retain its ordinary reference image and display ${isFailure(phase) ? 'no failed artifact' : 'its generated artifact once'}`,
      uiTimeoutMs
    )
    for (const testId of ['generated-image', 'assistant-markdown-image']) {
      assert.equal(
        await control.command('getElementCount', `${message} [data-testid="${testId}"]`),
        testId === 'generated-image' && isFailure(phase) ? '0' : '1',
        `The ${phase} message duplicated or removed its ${testId}`
      )
    }
    assert.ok((await control.command('getText', message)).includes(completed(phase)))
  }

  return {
    async prepareApp({ codexHome }) {
      pluginHome = codexHome
      const pluginRoot = join(codexHome, 'plugins/cache/wework-personal', PLUGIN_PROVIDER, '1.0.0')
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await mkdir(lifecycleDirectory, { recursive: true })
      await writeFile(
        join(pluginRoot, '.codex-plugin/plugin.json'),
        JSON.stringify({
          name: PLUGIN_PROVIDER,
          version: '1.0.0',
          description: 'Image adapter E2E',
        })
      )
      await copyFile(
        new URL('../fixtures/openai-image-adapter.mjs', import.meta.url),
        join(pluginRoot, 'adapter.mjs')
      )
      await writeFile(
        join(pluginRoot, 'wework.image-provider.json'),
        JSON.stringify({
          version: 1,
          id: PLUGIN_PROVIDER,
          displayName: 'Real image adapter process',
          defaultModel: PLUGIN_MODEL,
          command: process.execPath,
          args: [
            '${PLUGIN_ROOT}/adapter.mjs',
            `http://127.0.0.1:${process.env.WEWORK_E2E_MODEL_SERVER_PORT}/v1`,
            lifecycleDirectory,
          ],
        })
      )
      await appendFile(
        join(codexHome, 'config.toml'),
        `\n[plugins."${PLUGIN_PROVIDER}@wework-personal"]\nenabled = true\n`
      )
      const directory = join(electronUserDataDirectory, 'model-connections')
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'model.yml'),
        JSON.stringify({
          version: 1,
          providers: [
            {
              id: PROVIDER,
              name: 'OpenAI Images protocol fixture',
              base_url: `http://127.0.0.1:${process.env.WEWORK_E2E_MODEL_SERVER_PORT}/v1`,
              api_format: 'openai-responses',
              api_key: API_KEY,
              models: [
                {
                  id: MODEL,
                  model_id: MODEL,
                  codex_catalog_model_id: 'wework-gpt-6.1-sol',
                  image_generation_enabled: true,
                },
              ],
            },
          ],
        }),
        { mode: 0o600 }
      )
      await writeFile(reference, PNG)
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST') return false
      if (url.pathname === '/v1/images/generations') {
        try {
          const body = await readRequestBody(request)
          assert.equal(request.headers.authorization, `Bearer ${API_KEY}`)
          await verifyAdapterRequest(request)
          imageRequests.push({ phase, operation: 'generate', body })
          assert.deepEqual(body, {
            model: usesPlugin(phase) ? PLUGIN_MODEL : IMAGE_MODEL,
            prompt: prompt(phase),
            n: 1,
            size: REQUEST_SIZE,
          })
          if (phase === 'unknown') {
            // The provider accepted a billable request before its receipt was lost.
            // Native transport/tool completion must surface the failure without reposting.
            response.destroy()
            return true
          }
          if (phase === 'plugin-failure') {
            response.writeHead(422, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'Adapter failure verification' } }))
            return true
          }
        } catch (error) {
          modelFailure = error
          response.writeHead(500)
          response.end('OpenAI Images generation protocol assertion failed')
          return true
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ created: 1, data: [{ b64_json: IMAGE_ARTIFACT_BASE64 }] }))
        return true
      }
      if (url.pathname === '/v1/images/edits') {
        try {
          assert.equal(request.headers.authorization, `Bearer ${API_KEY}`)
          await verifyAdapterRequest(request)
          const parts = await multipartParts(request)
          const images = parts.filter(part => part.filename !== undefined)
          const fields = Object.fromEntries(
            parts
              .filter(part => part.filename === undefined)
              .map(part => [part.name, part.bytes.toString('utf8')])
          )
          assert.deepEqual(fields, {
            model: usesPlugin(phase) ? PLUGIN_MODEL : IMAGE_MODEL,
            prompt: prompt(phase),
            n: '1',
            size: REQUEST_SIZE,
          })
          assert.deepEqual(
            images.map(part => part.name),
            ['image[]', 'image[]']
          )
          assert.deepEqual(
            images.map(part => part.filename),
            [
              basename((usesPlugin(phase) ? pluginGenerated : generated).absolute_path),
              basename(reference),
            ]
          )
          for (const image of images) assert.deepEqual(image.bytes, PNG)
          imageRequests.push({
            phase,
            operation: 'edit',
            filenames: images.map(part => part.filename),
          })
        } catch (error) {
          modelFailure = error
          response.writeHead(500)
          response.end('OpenAI Images edit protocol assertion failed')
          return true
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ created: 2, data: [{ b64_json: IMAGE_ARTIFACT_BASE64 }] }))
        return true
      }
      if (!['/responses', '/v1/responses'].includes(url.pathname)) return false
      const body = await readRequestBody(request)
      if (body.model !== MODEL) return false
      if (
        handleEmptyReplyPrediction(body, response) ||
        handleModelMaintenanceRequest(body, response)
      )
        return true
      if (!JSON.stringify(body.input ?? []).includes(PREFIX)) return false
      try {
        assert.equal(request.headers.authorization, `Bearer ${API_KEY}`)
        assert.equal(
          settled.has(phase),
          false,
          'The model restarted an already completed image turn'
        )
        const callId = `openai-images-${phase}`
        const id = `${callId}-response`
        let events
        if (requestContainsToolOutput(body, callId)) {
          if (phase === 'unknown') {
            assert.match(readMcpToolOutput(body, callId), /Image API request failed/)
            assert.match(
              readMcpToolOutput(body, callId),
              /result may be unknown; do not automatically resend generation/
            )
            assert.equal(imageRequests.filter(item => item.phase === 'unknown').length, 1)
          } else if (phase === 'plugin-failure') {
            assert.match(readMcpToolOutput(body, callId), /Image API returned HTTP 422/)
            assert.match(readMcpToolOutput(body, callId), /Adapter failure verification/)
            assert.equal(imageRequests.filter(item => item.phase === phase).length, 1)
          } else if (phase === 'generate') generated = await savedImage(body, callId)
          else if (phase === 'edit') edited = await savedImage(body, callId)
          else if (phase === 'plugin-generate') pluginGenerated = await savedImage(body, callId)
          else pluginEdited = await savedImage(body, callId)
          settled.add(phase)
          const image = {
            generate: generated,
            edit: edited,
            'plugin-generate': pluginGenerated,
            'plugin-edit': pluginEdited,
          }[phase]
          const content = [
            completed(phase),
            ...(isFailure(phase)
              ? []
              : [`![${PREFIX}_${phase}_ARTIFACT](<${image.absolute_path.replaceAll('\\', '/')}>)`]),
            `![${referenceAlt(phase)}](<${reference.replaceAll('\\', '/')}>)`,
          ].join('\n\n')
          events = [assistantMessage(content)]
        } else {
          const operation = phase.endsWith('edit') ? 'edit' : 'generate'
          const argumentsValue = { prompt: prompt(phase), size: REQUEST_SIZE, n: 1 }
          if (usesPlugin(phase)) argumentsValue.provider = PLUGIN_PROVIDER
          if (operation === 'edit')
            Object.assign(argumentsValue, {
              ...(usesPlugin(phase) ? {} : { provider: 'openai', model: IMAGE_MODEL }),
              image: [(usesPlugin(phase) ? pluginGenerated : generated).absolute_path, reference],
            })
          events = mcpToolRequestEvents(body, {
            toolName: operation,
            directToolName: `mcp__wework_images__${operation}`,
            argumentsValue,
            searchCallId: `${callId}-discover`,
            toolCallId: callId,
          }).events
        }
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      } catch (error) {
        modelFailure = error
        response.writeHead(500)
        response.end('OpenAI Images native tool assertion failed')
      }
      return true
    },

    async verify(control) {
      await waitForBundledMarketplaceRegistration(pluginHome)
      await createSingleRootLocalProject(control, workspacePath, 'openai-images')
      await selectE2EModel(control, `local-model:${MODEL}`, MODEL)
      await control.command('setAppPreferences', 'body', {
        value: JSON.stringify({ replyPredictionsEnabled: false }),
      })
      for (const current of PHASES) {
        phase = current
        const artifactDirectory = join(workspacePath, 'outputs/generated-images')
        const artifactsBefore = isFailure(phase) ? (await readdir(artifactDirectory)).sort() : null
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt(phase) })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        await waitForValue(
          async () => {
            if (modelFailure) throw modelFailure
            return control.command(
              'getText',
              `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
            )
          },
          text => text.includes(completed(phase)),
          `The real ${phase} image tool did not finish its conversation turn`,
          modelResponseTimeoutMs
        )
        await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
        await verifyMessageImages(control)
        if (artifactsBefore)
          assert.deepEqual(
            (await readdir(artifactDirectory)).sort(),
            artifactsBefore,
            `The ${phase} failure created an unexpected image artifact`
          )
        if (usesPlugin(phase)) await verifyAdapterReaped()
      }
      assert.deepEqual([...settled], PHASES)
      assert.deepEqual(
        imageRequests.map(item => item.operation),
        ['generate', 'edit', 'generate', 'generate', 'edit', 'generate']
      )
      assert.ok(generated && edited && pluginGenerated && pluginEdited)
      assert.equal((await readdir(lifecycleDirectory)).length, 3, 'Unexpected adapter launches')
      assert.deepEqual(
        await readFile(pluginGenerated.absolute_path),
        PNG,
        'Plugin editing overwrote its original image'
      )
      assert.deepEqual(
        await readFile(generated.absolute_path),
        PNG,
        'Editing overwrote its original image'
      )
      assert.deepEqual(
        await readFile(reference),
        PNG,
        'Editing changed the original reference file'
      )
    },
    diagnostics: () => ({
      phase,
      settled: [...settled],
      imageRequests,
      adapterProcesses: Object.fromEntries(adapterProcesses),
      failure: modelFailure?.message,
    }),
  }
}
