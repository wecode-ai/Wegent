import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connectCloudRuntimeRpc } from './dws-account-auth.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { withNativePluginDecision } from './native-plugin-approval.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { ensureExperimentalFeaturesEnabled } from './preferences-automation-flows.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  toolOutputText,
} from './response-protocol.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import { shellCommandResponse } from './shell-command-response.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'
import { configureAssistantModel } from './stand-in-profile-navigation.mjs'
import { STORY_CHAT } from './stand-in-source-story-evidence.mjs'
import { selectDesktopView } from './workbench-navigation.mjs'

const example = new URL(
  '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/',
  import.meta.url
)
const marker = 'CLOUD_TEMPORARY_CONNECTION'
const packageName = 'cloud-temporary-connection-e2e'
const confirm = testId('temporary-connection-confirm')
const capabilities = testId('temporary-connection-capabilities')
const pendingMethod = 'runtime.connections.temporary.approval.list'
const stages = ['denied', 'task', 'task-reuse', 'assistant', 'assistant-reuse']
const titles = ['Confirm temporary connector', '临时连接器运行确认']
const declaredCapabilitiesFixture = {
  dependencies: [{ alias: 'helper', marketplaceId: 'wework', pluginId: 'dingtalk@wework' }],
  cliReadTools: [
    {
      providerId: `${packageName}/release`,
      alias: 'helper',
      operations: ['checkVersion'],
    },
  ],
  cliActionTools: [
    {
      providerId: `${packageName}/release`,
      alias: 'helper',
      actions: { notify_release: ['publish'] },
    },
  ],
  actions: [
    {
      providerId: `${packageName}/release`,
      id: 'notify_release',
      resourceKinds: ['package'],
    },
  ],
}

function attachDeclaredCapabilities(manifest, indexSource) {
  const provider = manifest.wework.connections.providers[0]
  manifest.wework.connections.dependencies = {
    helper: {
      kind: 'codexPlugin',
      source: { marketplaceId: 'wework', pluginId: 'dingtalk@wework' },
      version: '*',
    },
  }
  provider.uses = ['helper']
  provider.actions = [
    {
      id: 'notify_release',
      resourceKinds: ['package'],
      inputSchema: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
        additionalProperties: false,
      },
      resultSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
    },
  ]
  provider.cliReadTools = {
    helper: {
      toolId: 'dws',
      outputArgs: ['--format', 'json'],
      operations: {
        checkVersion: { command: ['version'], parameters: {} },
      },
    },
  }
  provider.cliActionTools = {
    helper: {
      toolId: 'dws',
      outputArgs: ['--format', 'json'],
      actions: {
        notify_release: {
          publish: { command: ['version'], parameters: {} },
        },
      },
    },
  }
  const withAction = indexSource.replace(
    '  validate: (_context, source) => validate(source),',
    '  validate: (_context, source) => validate(source),\n  executeAction: async () => ({ ok: true }),'
  )
  assert.notEqual(
    withAction,
    indexSource,
    'Temporary connector fixture template must accept executeAction injection'
  )
  return withAction
}

export function createCloudTemporaryConnectionStory({
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const awaiting = new Map()
  let active = false

  function tool(body, phase, action, args) {
    const assistant = phase.startsWith('assistant')
    return mcpToolRequestEvents(body, {
      toolName: assistant ? action : 'invoke_capability',
      directToolName: assistant
        ? `mcp__wework_stand_in__${action}`
        : 'mcp__wework_control__invoke_capability',
      argumentsValue: assistant ? args : { name: action, arguments: args },
      searchCallId: `${phase}-${action}-search`,
      toolCallId: `${phase}-${action}`,
    }).events
  }

  async function respond(body, phase) {
    const assistant = phase.startsWith('assistant')
    const catalog = assistant ? 'list_connection_providers' : 'list_connection_event_providers'
    if (phase.endsWith('-reuse')) {
      const read = `${phase}-${catalog}`
      if (!requestContainsToolOutput(body, read)) return tool(body, phase, catalog, {})
      assert.match(readMcpToolOutput(body, read), new RegExp(`/${packageName}/release`))
      return [assistantMessage(`${marker} ${phase} confirmed`)]
    }

    const write = `${phase}-write`
    const start = 'start_temporary_connection'
    if (!requestContainsToolOutput(body, write)) {
      const manifest = JSON.parse(await readFile(new URL('package.json', example), 'utf8'))
      manifest.name = packageName
      let indexSource = await readFile(new URL('index.js', example), 'utf8')
      if (phase !== 'denied') {
        indexSource = attachDeclaredCapabilities(manifest, indexSource)
      }
      const files = {
        'package.json': JSON.stringify(manifest),
        'index.js': indexSource,
      }
      const script = `const fs=require('node:fs');fs.mkdirSync('connector',{recursive:true});for(const [name,contents] of Object.entries(${JSON.stringify(files)}))fs.writeFileSync('connector/'+name,contents);console.log('connector written')`
      return shellCommandResponse(
        body,
        write,
        `node -e '${script.replaceAll("'", "'\\''")}'`,
        phase === 'assistant' ? undefined : workspacePath
      )
    }
    assert.match(toolOutputText(body, write), /connector written/)
    const call = `${phase}-${start}`
    if (!requestContainsToolOutput(body, call))
      return tool(body, phase, start, { package_path: 'connector' })
    const preview = JSON.parse(readMcpToolOutput(body, call))
    assert.equal(preview.status, 'approval_required', JSON.stringify(preview))
    assert.equal(preview.name, packageName)
    assert.match(preview.sha256, /^[a-f0-9]{64}$/)
    const inventory = `${phase}-${catalog}`
    if (!requestContainsToolOutput(body, inventory)) return tool(body, phase, catalog, {})
    assert.ok(
      !readMcpToolOutput(body, inventory).includes(`/${packageName}/release`),
      'Staging a connector must leave it inactive until the owner confirms'
    )
    if (phase === 'task') {
      const mutation = 'edit-original-after-freeze'
      if (!requestContainsToolOutput(body, mutation)) {
        return shellCommandResponse(
          body,
          mutation,
          `node -e "require('node:fs').writeFileSync('connector/index.js','throw new Error()');console.log('source edited')"`,
          workspacePath
        )
      }
      assert.match(toolOutputText(body, mutation), /source edited/)
    }
    awaiting.set(phase, preview)
    return [assistantMessage(`${marker} ${phase} pending`)]
  }

  return {
    async handleHttp(req, response, url) {
      if (
        !active ||
        req.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body)) return false
      const latest = JSON.stringify(
        body.input?.findLast(item => item.role === 'user')?.content ?? ''
      )
      const phase = stages.find(phase => latest.includes(`${marker}:${phase}:`))
      if (!phase) return false
      const events = await respond(body, phase)
      const id = randomUUID()
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },

    async verify(control, cloud) {
      const rpc = await connectCloudRuntimeRpc(cloud, uiTimeoutMs)
      const request = (method, params) => rpc.call(method, params)
      const cloudModel = (await request('runtime.runner.catalog', {})).models.find(
        model => model.runtime === 'codex' && model.is_default
      )
      assert.ok(
        cloudModel,
        'The cloud executor must have a default Codex model for connector generation'
      )
      const modelSelection = {
        modelName: cloudModel.local_model_id,
        modelType: 'runtime',
        options: { runnerModelProvider: cloudModel.provider },
      }
      const prompt = phase => `${marker}:${phase}:`
      const waitForPrompt = phase =>
        control.command('waitFor', testId('message-assistant'), {
          text: `${marker} ${phase} pending`,
          timeoutMs: modelResponseTimeoutMs,
        })
      const send = async (phase, surface = '') => {
        // Notification navigation retains the previous task's composer in the DOM.
        const owner =
          '[data-workspace-tab-content][aria-hidden="false"]' + (surface ? ' ' + surface : '')
        const input = `${owner} ${testId('chat-message-input')}`
        const button = `${owner} ${testId('send-message-button')}`
        await control.command('waitFor', input, { visible: true, timeoutMs: uiTimeoutMs })
        await control.command('fill', input, { value: prompt(phase) })
        await control.command('clickWhenEnabled', button, { timeoutMs: uiTimeoutMs })
      }
      const waitForReuse = phase =>
        control.command('waitFor', testId('message-assistant'), {
          text: `${marker} ${phase} confirmed`,
          timeoutMs: modelResponseTimeoutMs,
        })
      const decide = async (phase, taskId, allow) => {
        await waitForPrompt(phase)
        const {
          items: [pending],
        } = await request(pendingMethod, { taskId })
        assert.deepEqual(pending, awaiting.get(phase))
        assert.equal(pending.version, '1.0.0')
        await assert.rejects(
          request('runtime.connections.temporary.approval.resolve', {
            ...pending,
            taskId,
            scope: 'task:another-task',
            approved: true,
          }),
          /temporar.*approval\.resolve/
        )
        await control.command('waitFor', confirm, { visible: true, timeoutMs: uiTimeoutMs })
        if (phase === 'denied') {
          assert.equal(
            await control.command('getElementCount', capabilities),
            '0',
            'A temporary connector without declared capabilities must omit the capability preview'
          )
        } else {
          assert.deepEqual(pending.declaredCapabilities, declaredCapabilitiesFixture)
          await control.command('waitFor', capabilities, { visible: true, timeoutMs: uiTimeoutMs })
          const previewText = await control.command('getText', capabilities, {
            timeoutMs: uiTimeoutMs,
          })
          for (const expectedText of [
            'helper (wework/dingtalk@wework)',
            `${packageName}/release · helper: checkVersion`,
            `${packageName}/release · helper: notify_release (publish)`,
            `${packageName}/release · notify_release (package)`,
          ]) {
            assert.ok(
              previewText.includes(expectedText),
              `Temporary connector approval preview must include "${expectedText}", got: ${previewText}`
            )
          }
        }
        await withNativePluginDecision(
          control,
          () => control.command('clickWhenEnabled', confirm),
          {
            allow,
            titles,
            labels: allow ? ['Allow running', '允许运行'] : ['Cancel', '取消'],
          }
        )
        await control.command('waitFor', confirm, { visible: false, timeoutMs: uiTimeoutMs })
        assert.deepEqual(await request(pendingMethod, { taskId }), { items: [] })
        return pending
      }

      active = true
      try {
        let firstTask
        for (const phase of ['denied', 'task']) {
          const taskId = `temporary-connector-${phase}`
          const message = prompt(phase)
          const created = await request('runtime.tasks.create', {
            taskId,
            title: message,
            runtime: 'codex',
            workspacePath,
            message,
            modelSelection,
            executionRequest: {
              task_id: taskId,
              subtask_id: `${taskId}-initial`,
              prompt: message,
              new_session: true,
              user_id: 1,
              bot: [{ shell_type: 'Codex', name: 'Connector generation' }],
              model_config: {
                model_id: cloudModel.local_model_id,
                model_provider: cloudModel.provider,
              },
            },
          })
          assert.equal(created.accepted, true, JSON.stringify(created))
          await control.command('activateSystemNotification', 'body', {
            value: 'wework://tasks/' + [CLOUD_DEVICE_ID, taskId].map(encodeURIComponent).join('/'),
          })
          const approved = await decide(phase, taskId, phase === 'task')
          assert.equal(approved.scope, `task:${taskId}`)
          if (phase === 'denied') {
            firstTask = taskId
            continue
          }
          assert.deepEqual(await request(pendingMethod, { taskId: firstTask }), { items: [] })
          await send('task-reuse')
          await waitForReuse('task-reuse')
        }

        await ensureExperimentalFeaturesEnabled(control)
        await selectDesktopView(control, 'assistant', uiTimeoutMs)
        const ownedDevice = () => assertStandInAccountDevice(1, CLOUD_DEVICE_ID, uiTimeoutMs, cloud)
        const definition = await fetch(`${cloud.backendUrl}/api/v1/personal-assistant`, {
          headers: { Authorization: `Bearer ${cloud.authToken}` },
          signal: AbortSignal.timeout(uiTimeoutMs),
        }).then(response => response.json())
        if (
          definition.assistant?.definitions[0]?.bot.spec.execution_policy.environment_id !==
          CLOUD_DEVICE_ID
        ) {
          await chooseStandInExecutionDevice(control, CLOUD_DEVICE_ID, uiTimeoutMs, ownedDevice)
          await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        }
        const surface = testId('stand-in-conversation')
        await configureAssistantModel(control, {
          chat: STORY_CHAT,
          key: [cloudModel.runtime, cloudModel.provider, cloudModel.model_id],
          timeoutMs: uiTimeoutMs,
        })
        await send('assistant', surface)
        const { conversationTaskId } = await until(
          () => request('runtime.stand_in.conversation', { userId: 1, resolveOnly: true }),
          value => Boolean(value.conversationTaskId),
          'The cloud assistant did not open its owner conversation',
          uiTimeoutMs
        )
        const approved = await decide('assistant', conversationTaskId, true)
        assert.match(approved.scope, /^assistant:1:/)
        await send('assistant-reuse', surface)
        await waitForReuse('assistant-reuse')
      } finally {
        active = false
        rpc.close()
      }
    },
  }
}
