import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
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
const REQUEST_SIZE = '1024x1024'
// Keep simulated model output small; original-byte transport and actual decoded
// dimensions are asserted separately from the requested provider size.
const PNG = Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64')
const GALLERY_IMAGES = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="generated-image"]`
const prompt = phase => `${PREFIX}_${phase}: draw or edit the requested verification image`
const completed = phase => `${PREFIX}_${phase}_DONE`
const referenceAlt = phase => `${PREFIX}_${phase}_REFERENCE`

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
 * HTTP transport, original-file reads, artifact saving and Electron galleries are real.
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
  let modelFailure
  const settled = new Set()
  const imageRequests = []
  const reference = join(workspacePath, 'openai-images-reference.png')

  async function savedImage(body, callId) {
    const output = JSON.parse(readMcpToolOutput(body, callId))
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

  async function verifyGallery(control, count) {
    await waitForValue(
      async () => {
        if (modelFailure) throw modelFailure
        return JSON.parse(await control.command('getImageLoadState', GALLERY_IMAGES))
      },
      images =>
        images.length === count &&
        images.every(
          image =>
            image.complete &&
            image.naturalWidth === 10 &&
            image.naturalHeight === 10 &&
            image.sourceProtocol === 'blob:'
        ),
      `The ${phase} turn did not decode ${count} real 10x10 workspace images in its gallery`,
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
        state.images.length === 2 &&
        state.images.every(
          image =>
            image.complete &&
            image.naturalWidth === 10 &&
            image.naturalHeight === 10 &&
            image.sourceProtocol === 'blob:'
        ),
      `The ${phase} message must display its generated artifact once and retain its ordinary reference image`,
      uiTimeoutMs
    )
    for (const testId of ['generated-image', 'assistant-markdown-image']) {
      assert.equal(
        await control.command('getElementCount', `${message} [data-testid="${testId}"]`),
        '1',
        `The ${phase} message duplicated or removed its ${testId}`
      )
    }
    assert.ok((await control.command('getText', message)).includes(completed(phase)))
  }

  return {
    async prepareApp() {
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
          imageRequests.push({ phase, operation: 'generate', body })
          assert.deepEqual(body, {
            model: IMAGE_MODEL,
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
          const parts = await multipartParts(request)
          const images = parts.filter(part => part.filename !== undefined)
          const fields = Object.fromEntries(
            parts
              .filter(part => part.filename === undefined)
              .map(part => [part.name, part.bytes.toString('utf8')])
          )
          assert.deepEqual(fields, {
            model: IMAGE_MODEL,
            prompt: prompt('edit'),
            n: '1',
            size: REQUEST_SIZE,
          })
          assert.deepEqual(
            images.map(part => part.name),
            ['image[]', 'image[]']
          )
          assert.deepEqual(
            images.map(part => part.filename),
            [basename(generated.absolute_path), basename(reference)]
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
          } else if (phase === 'generate') generated = await savedImage(body, callId)
          else edited = await savedImage(body, callId)
          settled.add(phase)
          const image = phase === 'generate' ? generated : edited
          const content =
            phase === 'unknown'
              ? completed(phase)
              : [
                  completed(phase),
                  `![${PREFIX}_${phase}_ARTIFACT](<${image.absolute_path.replaceAll('\\', '/')}>)`,
                  `![${referenceAlt(phase)}](<${reference.replaceAll('\\', '/')}>)`,
                ].join('\n\n')
          events = [assistantMessage(content)]
        } else {
          const operation = phase === 'edit' ? 'edit' : 'generate'
          const argumentsValue = { prompt: prompt(phase), size: REQUEST_SIZE, n: 1 }
          if (phase === 'edit')
            Object.assign(argumentsValue, {
              provider: 'openai',
              model: IMAGE_MODEL,
              image: [generated.absolute_path, reference],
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
      await createSingleRootLocalProject(control, workspacePath, 'openai-images')
      await selectE2EModel(control, `local-model:${MODEL}`, MODEL)
      await control.command('setAppPreferences', 'body', {
        value: JSON.stringify({ replyPredictionsEnabled: false }),
      })
      for (const current of ['generate', 'edit', 'unknown']) {
        phase = current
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
        await verifyGallery(control, phase === 'generate' ? 1 : 2)
        if (phase !== 'unknown') await verifyMessageImages(control)
      }
      assert.deepEqual([...settled], ['generate', 'edit', 'unknown'])
      assert.deepEqual(
        imageRequests.map(item => item.operation),
        ['generate', 'edit', 'generate']
      )
      assert.ok(generated && edited)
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
      failure: modelFailure?.message,
    }),
  }
}
