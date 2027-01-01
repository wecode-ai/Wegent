import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { dirname, join, parse, resolve as resolvePath } from 'node:path'
import { gunzipSync } from 'node:zlib'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  IMAGE_ARTIFACT_BASE64,
  createSingleRootLocalProject,
  selectE2EModel,
  resultDir,
} from '../modules/shared.mjs'
import { inputUserMessageTexts } from '../modules/desktop-server.mjs'
import {
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { loadMobileLocalPayloadBuilders } from '../modules/mobile-local-payload-builders.mjs'
import { createMobileRuntimeQuestions } from '../modules/mobile-runtime-questions.mjs'
import { createMobileSubagentTranscript } from '../modules/mobile-subagent-transcript.mjs'
import { verifyRemoteAntigravityModelSync } from '../modules/remote-model-sync.mjs'

const TOGGLE = '[data-testid="remote-task-access-toggle"]'
const LOCAL_PROMPT = 'WEWORK_LOCAL_TASK_REMOTE_ACCESS'
const REMOTE_PROMPT = 'WEWORK_CONTINUE_ORIGINAL_LOCAL_TASK'
const CREATE_PROMPT = 'WEWORK_CREATE_FROM_PHONE_ON_LOCAL_COMPUTER'
const PRIVATE_PROMPT = 'WEWORK_LOCAL_TASK_AFTER_REMOTE_ACCESS_REVOCATION'
const COMPLETE = `${REMOTE_PROMPT}_COMPLETE`
const CLOUD_MODEL_SELECTION = {
  modelName: CLOUD_PUBLIC_MODEL_NAME,
  modelType: 'public',
  options: CLOUD_PUBLIC_MODEL_OPTIONS,
}
const taskId = task => task.taskId ?? task.localTaskId ?? task.id
const tasks = work => (work.workspaces ?? []).flatMap(workspace => workspace.tasks ?? [])
const decode = value =>
  value?.encoding === 'gzip+base64+json'
    ? JSON.parse(gunzipSync(Buffer.from(value.payload, 'base64')).toString('utf8'))
    : value
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
  'base64'
)

// Both desktop installations run on the test host. Select a real registered
// icon whose base64 response fits below the 512 KiB RPC compression threshold.
function transportableLogo(root, logo) {
  if (!root || !logo || /^(?:https?:|data:)/.test(logo)) return null
  const path = resolvePath(root, logo)
  const file = statSync(path, { throwIfNoEntry: false })
  return file?.isFile() && file.size > 0 && file.size <= 256 * 1024 ? path : null
}

function registeredPluginLogoPath(catalog) {
  for (const marketplace of catalog?.marketplaces ?? []) {
    for (const plugin of marketplace?.plugins ?? []) {
      const root = typeof plugin?.source?.path === 'string' ? plugin.source.path.trim() : ''
      const logo =
        typeof plugin?.interface?.logo === 'string'
          ? plugin.interface.logo.trim()
          : typeof plugin?.interface?.composerIcon === 'string'
            ? plugin.interface.composerIcon.trim()
            : ''
      const path = transportableLogo(root, logo)
      if (path) return path
    }
  }
  for (const plugin of catalog?.store?.plugins ?? []) {
    const root = typeof plugin?.pluginPath === 'string' ? plugin.pluginPath.trim() : ''
    const logo = typeof plugin?.logo === 'string' ? plugin.logo.trim() : ''
    const path = transportableLogo(root, logo)
    if (path) return path
  }
  return null
}

function deferred() {
  let resolve
  const promise = new Promise(done => {
    resolve = done
  })
  return { promise, resolve }
}

// Only the model is simulated. UI, local IPC, both App installations, storage,
// hybrid device inventory, authenticated task RPC, and live events are real.
export function createDesktopScenario({
  homePath,
  workspacePath,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let cloud
  let socket
  const mobileQuestions = createMobileRuntimeQuestions()
  const mobileSubagent = createMobileSubagentTranscript()
  const gates = new Map(
    [CREATE_PROMPT, REMOTE_PROMPT].map(prompt => [
      prompt,
      { first: deferred(), finish: deferred() },
    ])
  )
  return {
    codexConfigToml: '[features.multi_agent_v2]\nenabled = true\n',
    requiresCloudEnvironment: true,
    setCloudEnvironment(value) {
      cloud = value
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (await mobileQuestions.handleModel(body, response)) return true
      if (await mobileSubagent.handleModel(request.headers, body, response)) return true
      const input = inputUserMessageTexts(body).join('\n')
      const prompt = [CREATE_PROMPT, REMOTE_PROMPT, LOCAL_PROMPT, PRIVATE_PROMPT].find(value =>
        input.includes(value)
      )
      assert.ok(prompt, 'Unexpected model request outside the task-access case')
      assert.ok(input.includes(prompt), 'Unexpected model request outside the task-access case')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const text = `${prompt}_COMPLETE`
      const stream = streamingTextEvents(prompt, text, 'final_answer')
      const chunks = text.match(/[\s\S]{1,8}/g).map((delta, index) => ({
        type: 'response.output_text.delta',
        item_id: stream.itemId,
        output_index: 0,
        content_index: 0,
        delta,
        offset: index * 8,
      }))
      const gate = gates.get(prompt)
      response.write(createSse(stream.start))
      if (gate) await gate.first.promise
      response.write(createSse(chunks.slice(0, 1)))
      if (gate) await gate.finish.promise
      response.end(createSse([...chunks.slice(1), ...stream.finish]))
      return true
    },
    async verify(control) {
      const original = await cloud.waitForConnectedAppDevice()
      const route = original.execution_target_id
      assert.ok(route)
      assert.equal(original.runtime_features?.remoteTaskAccess?.enabled, false)
      await cloud.startDuplicateAppDeviceIdentity({ configureCodex: false })
      const peer = (await cloud.devices()).find(
        device => device.device_type === 'app' && device.id !== original.id
      )
      assert.ok(peer)
      assert.notEqual(peer.execution_target_id, route)
      assert.equal(peer.runtime_features?.remoteTaskAccess?.enabled, false)

      await createSingleRootLocalProject(control, workspacePath, 'remote-task-access-workspace')
      const before = new Set(
        tasks(JSON.parse(await control.command('getLocalRuntimeWork', 'body'))).map(taskId)
      )
      await control.command('click', '[data-testid="new-chat-button"]')
      await selectE2EModel(control)
      const imageName = 'mobile-preview.png'
      await control.command('dropFile', ACTIVE_COMPOSER_SELECTOR, {
        filename: imageName,
        mimeType: 'image/png',
        value: IMAGE_ARTIFACT_BASE64,
      })
      await control.command('waitFor', '[data-testid="attachment-badge"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: LOCAL_PROMPT })
      await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: `${LOCAL_PROMPT}_COMPLETE`,
          timeoutMs: workbenchReadyTimeoutMs,
        }
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`,
        { visible: false }
      )
      const local = JSON.parse(await control.command('getLocalRuntimeWork', 'body'))
      const task = tasks(local).find(item => !before.has(taskId(item)))
      assert.ok(task, 'Local task creation did not persist a new conversation')
      const address = {
        deviceId: route,
        taskId: taskId(task),
        workspacePath: task.workspacePath,
        runtime: task.runtime,
      }

      const { io } = createRequire(
        new URL('../../../../packages/chat-core/package.json', import.meta.url)
      )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
      socket = io(`${cloud.backendUrl}/wework-runtime`, {
        path: '/socket.io',
        auth: { token: cloud.authToken, client_origin: 'wework' },
        transports: ['websocket'],
        autoConnect: false,
        reconnection: false,
        forceNew: true,
      })
      const events = []
      socket.on('runtime:event', event => events.push(event))
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('connect_error', reject)
        socket.connect()
      })
      const rpc = (method, params = {}, device = route, relayTimeoutSeconds) =>
        socket.timeout(workbenchReadyTimeoutMs).emitWithAck('runtime:request', {
          type: 'request',
          id: `remote-access-${Date.now()}`,
          method,
          params,
          device_id: device,
          ...(relayTimeoutSeconds !== undefined && { timeout_seconds: relayTimeoutSeconds }),
        })
      const predictionId = `reply-prediction-${randomUUID()}`
      const predict = () =>
        rpc('runtime.text.predict_reply', {
          ...address,
          requestId: predictionId,
          latestTurnId: 'not-the-latest-turn',
        })
      const cancelPrediction = () =>
        rpc('runtime.text.cancel', { deviceId: route, taskId: predictionId })
      const readComposerCatalog = (device = route) =>
        rpc(
          'runtime.composer.catalog.read',
          { taskId: address.taskId, forceRefresh: false },
          device
        )
      const outsidePluginImagePath = join(workspacePath, 'outside-plugin-image.png')
      await writeFile(outsidePluginImagePath, PNG_1X1)
      const readComposerPluginImage = (imagePath = outsidePluginImagePath, device = route) =>
        rpc('runtime.composer.plugin_image.read', { path: imagePath }, device)
      assert.equal((await predict()).error?.code, 'remote_control_disabled')
      assert.equal((await readComposerCatalog()).error?.code, 'remote_control_disabled')
      assert.equal((await readComposerPluginImage()).error?.code, 'remote_control_disabled')
      const catalogParams = { catalogSource: 'device', checkAccounts: false }
      const catalogDenied = await rpc('runtime.connections.catalog', catalogParams)
      assert.equal(catalogDenied.error?.code, 'remote_control_disabled')
      const emailDenied = await rpc('runtime.connections.email.accounts', { action: 'list' })
      assert.equal(emailDenied.error?.code, 'remote_control_disabled')
      const calendarDenied = await rpc('runtime.automations.list')
      assert.equal(calendarDenied.error?.code, 'remote_control_disabled')
      const denied = await rpc('runtime.tasks.list')
      assert.equal(denied.ok, false)
      assert.equal(denied.error.code, 'remote_control_disabled')
      const files = await loadMobileLocalPayloadBuilders()
      const requestFile = async (method, params, target) => {
        assert.equal(target, route)
        const response = await rpc(method, params, target)
        if (!response.ok) throw new Error(response.error?.code ?? 'Missing RPC result')
        return decode(response.result)
      }
      const browse = path => files.browseProjectDirectory(requestFile, route, path)
      const browseFilesystem = path =>
        files.browseProjectDirectory(requestFile, route, path, {
          scope: 'filesystem',
          showHidden: false,
        })
      await assert.rejects(browse(), /remote_control_disabled/)
      await assert.rejects(browseFilesystem(), /remote_control_disabled/)
      const createDenied = await rpc('runtime.tasks.create', {
        taskId: randomUUID(),
        message: CREATE_PROMPT,
      })
      assert.equal(createDenied.ok, false)
      assert.equal(createDenied.error.code, 'remote_control_disabled')
      await control.command('navigate', 'body', { value: '/settings/connections' })
      await control.command('waitFor', TOGGLE)
      assert.equal(
        await control.command('getAttribute', TOGGLE, { value: 'aria-checked' }),
        'false'
      )
      await control.command('clickWhenEnabled', TOGGLE)
      await until(
        () => cloud.devices(),
        devices =>
          devices.find(device => device.id === original.id)?.runtime_features?.remoteTaskAccess
            ?.enabled === true,
        'Local consent did not reach the real device inventory',
        workbenchReadyTimeoutMs
      )

      const stalePrediction = await predict()
      assert.equal(stalePrediction.ok, true, JSON.stringify(stalePrediction.error))
      assert.equal(decode(stalePrediction.result).suggestion, null)
      const cancellation = await cancelPrediction()
      assert.equal(cancellation.ok, true, JSON.stringify(cancellation.error))
      assert.equal(decode(cancellation.result).cancelled, false)
      const decodedComposerCatalog = await until(
        async () => {
          const response = await readComposerCatalog()
          assert.equal(response.ok, true, JSON.stringify(response.error))
          return decode(response.result)
        },
        catalog => Boolean(registeredPluginLogoPath(catalog)),
        'The authorized desktop did not expose a registered plugin icon within the RPC size budget in its composer catalog',
        workbenchReadyTimeoutMs
      )
      assert.equal(decodedComposerCatalog.taskId, address.taskId)
      assert.ok(Array.isArray(decodedComposerCatalog.marketplaces))
      assert.ok(Array.isArray(decodedComposerCatalog.store?.plugins))
      const registeredPluginImagePath = registeredPluginLogoPath(decodedComposerCatalog)
      assert.ok(registeredPluginImagePath)
      assert.equal(
        (await readComposerCatalog(peer.execution_target_id)).error?.code,
        'remote_control_disabled'
      )
      const registeredPluginImage = await readComposerPluginImage(registeredPluginImagePath)
      assert.equal(registeredPluginImage.ok, true, JSON.stringify(registeredPluginImage.error))
      const decodedPluginImage = decode(registeredPluginImage.result)
      assert.match(decodedPluginImage.mimeType, /^image\//)
      const imageBytes = Buffer.from(decodedPluginImage.bytesBase64, 'base64')
      assert.ok(imageBytes.length > 0)
      assert.equal(imageBytes.length, statSync(registeredPluginImagePath).size)
      assert.equal(
        (await readComposerPluginImage(registeredPluginImagePath, peer.execution_target_id)).error
          ?.code,
        'remote_control_disabled'
      )
      assert.equal(
        (await readComposerPluginImage(outsidePluginImagePath)).error?.code,
        'plugin_image_read_failed'
      )
      assert.equal(
        (await readComposerPluginImage(outsidePluginImagePath, peer.execution_target_id)).error
          ?.code,
        'remote_control_disabled'
      )
      const generate = await rpc('runtime.text.generate')
      assert.equal(generate.error?.code, 'remote_control_disabled')
      const catalog = await rpc('runtime.connections.catalog', catalogParams)
      assert.equal(catalog.ok, true, JSON.stringify(catalog.error))
      assert.ok(Array.isArray(decode(catalog.result).items))
      const peerCatalog = await rpc(
        'runtime.connections.catalog',
        catalogParams,
        peer.execution_target_id
      )
      assert.equal(peerCatalog.error?.code, 'remote_control_disabled')
      const emailList = await rpc('runtime.connections.email.accounts', { action: 'list' })
      assert.equal(emailList.ok, true, JSON.stringify(emailList.error))
      assert.ok(Array.isArray(decode(emailList.result).items))
      const peerEmail = await rpc(
        'runtime.connections.email.accounts',
        { action: 'list' },
        peer.execution_target_id
      )
      assert.equal(peerEmail.error?.code, 'remote_control_disabled')
      const ownerResponse = await fetch(`${cloud.backendUrl}/api/users/me`, {
        headers: { Authorization: `Bearer ${cloud.authToken}` },
      })
      assert.equal(ownerResponse.status, 200)
      const { id: userId } = await ownerResponse.json()
      const foreignEmail = await rpc('runtime.connections.email.accounts', {
        action: 'list',
        userId: userId + 1,
      })
      assert.equal(foreignEmail.error?.code, 'permission_denied')
      const profile = await rpc('runtime.stand_in.personal.get', { userId })
      assert.equal(profile.ok, true, JSON.stringify(profile.error))
      const settings = decode(profile.result)
      const foreignSave = await rpc('runtime.stand_in.personal.save', {
        userId: userId + 1,
        settings,
      })
      assert.equal(foreignSave.error?.code, 'permission_denied')
      const save = await rpc('runtime.stand_in.personal.save', { userId, settings })
      assert.equal(save.ok, true, JSON.stringify(save.error))
      assert.ok(decode(save.result).version > settings.version)

      const calendar = {
        id: randomUUID(),
        version: 0,
        name: 'Remote assistant calendar',
        prompt: 'Prepare a summary',
        schedule: { type: 'cron', expression: '0 9 * * *' },
        enabled: false,
        taskPayload: { prompt: 'Prepare a summary' },
        taskRequest: { standInCalendar: {}, standInOwner: { userId, roleId: '@primary' } },
      }
      const forbiddenCalendar = await rpc('runtime.automations.create', {
        automation: { ...calendar, taskRequest: {} },
      })
      assert.equal(forbiddenCalendar.ok, false)
      const calendarCreated = await rpc('runtime.automations.create', { automation: calendar })
      assert.equal(calendarCreated.ok, true, JSON.stringify(calendarCreated.error))
      const calendarList = await rpc('runtime.automations.list')
      assert.equal(calendarList.ok, true, JSON.stringify(calendarList.error))
      assert.ok(decode(calendarList.result).items.some(item => item.id === calendar.id))
      const savedCalendar = decode(calendarCreated.result).automation
      const calendarUpdated = await rpc('runtime.automations.update', {
        automation: { ...savedCalendar, name: 'Updated remote calendar' },
      })
      assert.equal(calendarUpdated.ok, true, JSON.stringify(calendarUpdated.error))
      const calendarDeleted = await rpc('runtime.automations.delete', { automationId: calendar.id })
      assert.equal(calendarDeleted.ok, true, JSON.stringify(calendarDeleted.error))
      assert.equal(decode(calendarDeleted.result).deleted, true)

      // Mobile reads APP model metadata through the same authorized PC catalog.
      const catalogResponse = await fetch(
        `${cloud.backendUrl}/api/v1/resources/execution-environments`,
        { headers: { Authorization: `Bearer ${cloud.authToken}` } }
      )
      assert.equal(catalogResponse.status, 200)
      const catalogs = await catalogResponse.json()
      const targetCatalog = catalogs.find(item => item.id === String(original.id))
      assert.ok(targetCatalog, 'The selected computer is missing its authorized model catalog')
      assert.equal(targetCatalog.device_key, route)
      assert.ok(
        targetCatalog.models.some(
          model => model.runtime === 'codex' && model.provider && model.model_id
        ),
        'The selected computer did not expose its native Codex model identities'
      )
      for (const model of targetCatalog.models) {
        for (const privateField of ['modelConfig', 'api_key', 'auth_token', 'responses_url']) {
          assert.equal(Object.hasOwn(model, privateField), false)
        }
      }

      const listing = await rpc('runtime.tasks.list')
      assert.equal(listing.ok, true, JSON.stringify(listing.error))
      assert.ok(tasks(decode(listing.result)).some(item => taskId(item) === address.taskId))
      const history = await rpc('runtime.tasks.transcript', address)
      assert.equal(history.ok, true, JSON.stringify(history.error))
      assert.ok(JSON.stringify(decode(history.result)).includes(`${LOCAL_PROMPT}_COMPLETE`))
      // Exercise the actual desktop upload, canonical transcript and Mobile file decoder.
      const transcript = files.projectMobileRuntimeTranscript(decode(history.result))
      const image = transcript.messages
        .filter(message => message.role === 'user')
        .flatMap(message => message.attachments ?? [])
        .find(file => file.filename === imageName)
      assert.ok(image && image.id < 0, 'Expected a device-only attachment')
      const path = files.localAttachmentPath(image)
      assert.ok(path)
      const readImage = offset =>
        files.readRecordedAttachment(requestFile, route, address.taskId, image.id, offset, path)
      const bytes = []
      await files.copyWorkspaceFileChunks(readImage, chunk => bytes.push(chunk), {
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      })
      assert.deepEqual(Buffer.concat(bytes), Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64'))
      const peerDenied = await rpc('runtime.tasks.list', {}, peer.execution_target_id)
      assert.equal(
        peerDenied.ok,
        false,
        'Enabling one computer must not authorize another installation'
      )
      const toggleDenied = await rpc(
        'executor.remote_task_access.update',
        { enabled: true },
        peer.execution_target_id
      )
      assert.equal(
        toggleDenied.ok,
        false,
        'Another computer must never be able to change the local switch'
      )

      const createdTaskId = randomUUID()
      const createParams = { taskId: createdTaskId, message: CREATE_PROMPT }
      const peerResult = await rpc('runtime.tasks.create', createParams, peer.execution_target_id)
      assert.equal(peerResult.ok, false, 'Task creation crossed installation-local consent')
      assert.equal(peerResult.error.code, 'remote_control_disabled')
      const evidence = []
      const verifyLiveStreaming = async (prompt, id) => {
        const received = () => events.filter(event => event.payload?.taskId === id)
        await until(
          received,
          values => values.some(event => event.event === 'response.created'),
          'The reader did not receive the response start before model text',
          workbenchReadyTimeoutMs
        )
        evidence.push({ prompt, phase: 'waiting' })
        gates.get(prompt).first.resolve()
        await until(
          received,
          values => values.some(event => event.event === 'response.output_text.delta'),
          'The reader did not receive partial text while the model stream was open',
          workbenchReadyTimeoutMs
        )
        assert.ok(!received().some(event => event.event === 'response.completed'))
        evidence.push({ prompt, phase: 'partial' })
        gates.get(prompt).finish.resolve()
      }
      const createdResponse = await fetch(`${cloud.backendUrl}/api/runtime-work/create`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: 2,
          deviceId: route,
          taskId: createdTaskId,
          standaloneChatWorkspace: true,
          workspaceKind: 'chat',
          runtime: 'codex',
          message: CREATE_PROMPT,
          modelId: CLOUD_MODEL_SELECTION.modelName,
          modelType: CLOUD_MODEL_SELECTION.modelType,
          modelOptions: CLOUD_MODEL_SELECTION.options,
          modelSelection: CLOUD_MODEL_SELECTION,
        }),
      })
      assert.equal(createdResponse.ok, true, `Remote creation failed: ${createdResponse.status}`)
      const created = await createdResponse.json()
      assert.equal(created.accepted, true)
      assert.equal(created.taskId, createdTaskId)
      assert.ok(created.workspacePath.replaceAll('\\', '/').includes('/Documents/Codex/'))
      await verifyLiveStreaming(CREATE_PROMPT, createdTaskId)
      await until(
        () => events.filter(event => event.payload?.taskId === createdTaskId),
        values => values.some(event => event.event === 'response.completed'),
        'The phone-created conversation did not deliver live completion',
        workbenchReadyTimeoutMs
      )
      const assertStreaming = id => {
        const received = events.filter(event => event.payload?.taskId === id)
        assert.ok(received.every(event => event.payload.deviceId === route))
        const names = received.map(event => event.event)
        const firstDelta = names.indexOf('response.output_text.delta')
        assert.ok(names.indexOf('response.created') >= 0)
        assert.ok(firstDelta > names.indexOf('response.created'))
        assert.ok(names.filter(name => name === 'response.output_text.delta').length > 1)
        assert.ok(names.indexOf('response.completed') > firstDelta)
      }
      assertStreaming(createdTaskId)
      await until(
        () => rpc('runtime.tasks.transcript', { taskId: createdTaskId }),
        result =>
          result.ok && JSON.stringify(decode(result.result)).includes(`${CREATE_PROMPT}_COMPLETE`),
        'The phone-created conversation did not execute on the selected computer',
        workbenchReadyTimeoutMs
      )
      const home = await browse()
      assert.equal(home.path, home.homePath)
      assert.equal(home.parentPath, null)
      const documents = home.entries.find(entry => entry.name === 'Documents')
      assert.ok(documents, 'The desktop task workspace must be visible in the project picker')
      const folders = await browse(documents.path)
      assert.equal(folders.parentPath, home.path)
      assert.ok(folders.entries.some(entry => entry.name === 'Codex'))
      const deviceHome = await browseFilesystem()
      assert.equal(deviceHome.path, home.path)
      assert.equal(deviceHome.parentPath, dirname(home.path))
      assert.ok(deviceHome.rootPaths.includes(parse(home.path).root))
      await assert.rejects(browse(deviceHome.parentPath), /workspace_access_denied/)
      const outsideHome = await browseFilesystem(deviceHome.parentPath)
      assert.equal(outsideHome.path, deviceHome.parentPath)
      assert.ok(outsideHome.entries.some(entry => entry.path === home.path))
      const createdLocalWork = JSON.parse(await control.command('getLocalRuntimeWork', 'body'))
      assert.ok(tasks(createdLocalWork).some(item => taskId(item) === createdTaskId))

      const response = await fetch(`${cloud.backendUrl}/api/runtime-work/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          address,
          message: REMOTE_PROMPT,
          clientUserMessageId: 'mobile-continuation',
          modelSelection: CLOUD_MODEL_SELECTION,
        }),
      })
      assert.equal(response.ok, true, `Remote continuation failed: ${await response.text()}`)
      await verifyLiveStreaming(REMOTE_PROMPT, address.taskId)
      await until(
        () => events,
        values =>
          values.some(
            event =>
              event.payload?.taskId === address.taskId &&
              event.payload?.deviceId === route &&
              event.event === 'response.completed'
          ),
        'The remote reader did not receive the original task result on its unique device route',
        workbenchReadyTimeoutMs
      )
      assertStreaming(address.taskId)
      await writeFile(
        join(resultDir, 'remote-streaming-evidence.json'),
        JSON.stringify(evidence, null, 2)
      )
      const continued = await rpc('runtime.tasks.transcript', address)
      assert.ok(JSON.stringify(decode(continued.result)).includes(COMPLETE))

      await mobileQuestions.verify({
        workspaceRoot: join(homePath, '.wegent', 'workspace'),
        cloud,
        control,
        rpc,
        route,
        models: targetCatalog.models,
        timeoutMs: workbenchReadyTimeoutMs,
      })

      const subagent = await mobileSubagent.verify({
        cloud,
        mobile: files,
        rpc,
        route,
        peer,
        models: targetCatalog.models,
        timeoutMs: workbenchReadyTimeoutMs,
      })

      await verifyRemoteAntigravityModelSync({
        cloud,
        control,
        rpc,
        events,
        peer,
        peerContender: cloud.duplicateAppContender,
        uiTimeoutMs,
        workbenchReadyTimeoutMs,
      })

      // Remount settings to prove consent persistence before revoking it locally.
      // verifyRemoteAntigravityModelSync already leaves Machine A on '/'.
      await control.command('navigate', 'body', { value: '/settings/connections' })
      await control.command('waitFor', TOGGLE)
      await until(
        () => control.command('getAttribute', TOGGLE, { value: 'aria-checked' }),
        value => value === 'true',
        'Local consent was not persisted',
        uiTimeoutMs
      )
      await control.command('clickWhenEnabled', TOGGLE)
      await until(
        () => cloud.devices(),
        devices =>
          devices.find(device => device.id === original.id)?.runtime_features?.remoteTaskAccess
            ?.enabled === false,
        'Local revocation did not reach the device inventory',
        workbenchReadyTimeoutMs
      )
      assert.equal((await predict()).error?.code, 'remote_control_disabled')
      assert.equal((await cancelPrediction()).error?.code, 'remote_control_disabled')
      assert.equal((await readComposerCatalog()).error?.code, 'remote_control_disabled')
      assert.equal(
        (await readComposerPluginImage(registeredPluginImagePath)).error?.code,
        'remote_control_disabled'
      )
      const catalogRevoked = await rpc('runtime.connections.catalog', catalogParams)
      assert.equal(catalogRevoked.error?.code, 'remote_control_disabled')
      const emailRevoked = await rpc('runtime.connections.email.accounts', { action: 'list' })
      assert.equal(emailRevoked.error?.code, 'remote_control_disabled')
      const calendarRevoked = await rpc('runtime.automations.list')
      assert.equal(calendarRevoked.error?.code, 'remote_control_disabled')
      await assert.rejects(browse(documents.path), /remote_control_disabled/)
      await assert.rejects(browseFilesystem(deviceHome.parentPath), /remote_control_disabled/)
      await assert.rejects(readImage(0), /remote_control_disabled/)
      const revoked = await rpc('runtime.tasks.transcript', address)
      assert.equal(
        revoked.ok,
        false,
        'An already connected reader retained access after local revocation'
      )
      assert.equal(revoked.error.code, 'remote_control_disabled')
      const revokedChild = await rpc('runtime.tasks.transcript', subagent.childRpcQuery, route)
      assert.equal(
        revokedChild.ok,
        false,
        'An already connected reader retained access to the child thread after local revocation'
      )
      assert.equal(revokedChild.error?.code, 'remote_control_disabled')
      const deniedHistory = await fetch(`${cloud.backendUrl}/api/runtime-work/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(address),
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      })
      assert.equal(
        deniedHistory.status,
        403,
        'Revoked history must report an access denial over HTTP'
      )
      const deniedSubagentHistory = await fetch(`${cloud.backendUrl}/api/runtime-work/transcript`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...subagent.address,
          threadViewId: subagent.childThreadId,
          includeFullContent: true,
          transcriptProtocolVersion: 2,
        }),
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      })
      assert.equal(
        deniedSubagentHistory.status,
        403,
        'Revoked subagent threadViewId reads must report an access denial over HTTP'
      )
      const createRevoked = await rpc('runtime.tasks.create', {
        taskId: randomUUID(),
        message: CREATE_PROMPT,
      })
      assert.equal(createRevoked.ok, false, 'Creation remained available after revocation')
      assert.equal(createRevoked.error.code, 'remote_control_disabled')
      await control.command('navigate', 'body', { value: '/' })
      const privateBefore = new Set(
        tasks(JSON.parse(await control.command('getLocalRuntimeWork', 'body'))).map(taskId)
      )
      const eventOffset = events.length
      await control.command('click', '[data-testid="new-chat-button"]')
      await selectE2EModel(control)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PRIVATE_PROMPT })
      await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        { text: `${PRIVATE_PROMPT}_COMPLETE`, timeoutMs: workbenchReadyTimeoutMs }
      )
      const privateWork = JSON.parse(await control.command('getLocalRuntimeWork', 'body'))
      const privateTask = tasks(privateWork).find(item => !privateBefore.has(taskId(item)))
      assert.ok(privateTask, 'Local execution must remain available after remote revocation')
      const observeUntil = Date.now() + 1000
      await until(
        () => {
          assert.ok(
            !events.slice(eventOffset).some(event => event.payload?.taskId === taskId(privateTask)),
            'A connected remote reader received private task events after revocation'
          )
          return Date.now() >= observeUntil
        },
        done => done,
        'Private-event observation did not finish'
      )
    },
    async cleanup() {
      mobileQuestions.cleanup()
      for (const gate of gates.values()) {
        gate.first.resolve()
        gate.finish.resolve()
      }
      socket?.disconnect()
    },
  }
}
