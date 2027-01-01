import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ACTIVE_COMPOSER_SELECTOR, ACTIVE_WORKBENCH_SELECTOR, selectE2EModel } from './shared.mjs'
import { openComposerPluginPicker, testId } from './plugin-regression-fixture.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'
import { accountCommandResult } from './account-auth-command.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { assistantMessage, latestModelInputText } from './response-protocol.mjs'

const CONTINUATIONS = [
  '插件授权已完成。请从刚才因授权中断的位置继续任务，不要重复已经完成的操作。',
  'Plugin authorization is complete. Continue the task from the step blocked by authorization without repeating completed actions.',
]

export function createConversationAuthModelFixture({ slug, qrPrompt, ghResumePrompt }) {
  const cases = new Map()
  let githubRequests = 0
  let pendingCommand
  const runCommand = (body, state) => {
    state.callId = `${state.name}-${state.continuations.length}`
    pendingCommand = state
    const command = state.continuations.length
      ? (state.resumeCommand ?? state.command)
      : state.command
    return shellCommandResponse(body, state.callId, command)
  }
  return {
    cases,
    getGithubRequests: () => githubRequests,
    begin(name, connectorSlug = 'conversation-qr', pluginKey = slug) {
      assert.ok(!cases.has(name), `Duplicate conversation auth case: ${name}`)
      let release
      const responseReady = new Promise(resolve => {
        release = resolve
      })
      const state = {
        name,
        prompt: `${qrPrompt} ${name}`,
        connectorSlug,
        pluginKey,
        requests: 0,
        continuations: [],
        responseReady,
        release,
      }
      cases.set(name, state)
      return state
    },
    async respond(body) {
      const managed = pendingCommand
      if (managed) {
        const result = accountCommandResult(body.input, managed.callId)
        if (result?.sessionId)
          return shellCommandPollResponse(body, result.pollId, result.sessionId)
        if (result) {
          pendingCommand = undefined
          if (managed.continuations.length) {
            managed.retryResult = result.output
            return [assistantMessage(`${managed.prompt} completed`)]
          }
          managed.result = result.output
          if (managed.name === 'sdk-retry') {
            assert.match(result.output, /connector_auth_required[\s\S]*cloud-account-read/)
            return [assistantMessage('The second read succeeded in the same turn.')]
          }
          return [assistantMessage('The managed command could not run.')]
        }
      }
      const latest = latestModelInputText(body)
      if (latest.includes(ghResumePrompt)) {
        githubRequests += 1
        return [
          assistantMessage(
            'connector_auth_required\n\n- `pluginKey`: `github`\n- `connectorSlug`: `wework-github-cli`\n\nGitHub CLI login is required.'
          ),
        ]
      }
      const continuation = CONTINUATIONS.find(text => latest.includes(text))
      const requestText = JSON.stringify(body)
      const state = [...cases.values()]
        .reverse()
        .find(item => (continuation ? requestText : latest).includes(item.prompt))
      if (!state) {
        if (requestText.includes(qrPrompt)) {
          console.info('[plugin-conversation-auth] unmatched authorization inference', {
            matchedInRequest: [...cases.entries()]
              .filter(([, item]) => requestText.includes(item.prompt))
              .map(([name]) => name),
            lastInputRole: body.input?.at?.(-1)?.role,
            lastInputType: body.input?.at?.(-1)?.type,
          })
        }
        return null
      }
      if (continuation) {
        state.continuations.push(continuation)
        if (state.command) return runCommand(body, state)
        return [assistantMessage(`${state.prompt} completed`)]
      }
      state.requests += 1
      await state.responseReady
      if (state.command) return runCommand(body, state)
      if (state.name === 'authorization-code-discussion') {
        return [
          assistantMessage(
            'Authorization code discussion completed. The parser reads `connector_auth_required`, `pluginKey`: `hint.pluginKey` and `connectorSlug`: `conversation-qr`.'
          ),
        ]
      }
      return [
        assistantMessage(
          `connector_auth_required\npluginKey=${state.pluginKey}\nconnectorSlug=${state.connectorSlug}`
        ),
      ]
    },
  }
}

function managedReadCommand(installedId, ...commands) {
  const requests = commands.map(command => ({
    installed_plugin_id: Number(installedId),
    connector_slug: command === 'disabled-mail' ? 'mail' : 'scoped-qr',
    args: [command === 'disabled-mail' ? 'read' : command],
    ...(['renew-read', 'retry-read'].includes(command) && { account_id: 'qr@example.test' }),
  }))
  return `node -e 'const env = process.env; (async()=>{ for (const request of ${JSON.stringify(requests)}) {
    const response = await fetch(env.WEGENT_PLUGIN_AUTH_BROKER, {
      method:"POST", headers:{"content-type":"application/json",authorization:"Bearer "+env.WEGENT_PLUGIN_AUTH_BROKER_TOKEN},
      body:JSON.stringify(request)
    })
    const result = await response.json()
    console.log(result.error ?? result.stdout)
  }})()'`
}

async function sendManagedRequest(control, state) {
  await control.command('click', testId('new-chat-button'))
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: state.prompt })
  state.release()
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
}

export async function verifySdkReauthorization({
  control,
  authModel,
  homePath,
  installedId,
  captureScreenshot,
}) {
  const approved = join(homePath, 'scoped-qr-approved')
  const snapshot = async () => JSON.parse(await control.command('snapshot', 'body'))
  const taskId = page => new URL(page.location).searchParams.get('taskId')
  try {
    const retried = authModel.begin('sdk-retry', 'scoped-qr')
    retried.command = managedReadCommand(installedId, 'retry-read', 'retry-read')
    await writeFile(approved + '.first', 'first')
    await sendManagedRequest(control, retried)
    await control.command('waitFor', 'body', {
      text: 'The second read succeeded in the same turn.',
      timeoutMs: 15000,
    })
    assert.equal(retried.requests, 1)
    assert.equal(retried.continuations.length, 0)
    assert.ok(!(await snapshot()).testIds.includes('connector-auth-card'))

    const state = authModel.begin('sdk-command', 'scoped-qr')
    const mail = async action =>
      JSON.parse(
        await control.command('localConnectorAuth', 'body', {
          value: JSON.stringify({
            pluginKey: state.pluginKey,
            connectorSlug: 'mail',
            action,
            actionScope: 'managed',
          }),
        })
      )
    await mail('logout')
    assert.equal((await mail('health')).managedState, 'disabled')
    assert.ok(!(await snapshot()).testIds.includes('connector-auth-card'))
    await captureScreenshot(control, 'plugin-auth-sdk-retried.png', 'body')
    state.command = managedReadCommand(installedId, 'disabled-mail', 'renew-read')
    state.resumeCommand = managedReadCommand(installedId, 'renew-read')
    await writeFile(approved + '.pending', 'pending')
    await writeFile(approved + '.renew', 'renew')
    await sendManagedRequest(control, state)
    await control.command('waitFor', testId('connector-auth-card'), { timeoutMs: 15000 })
    assert.match(state.result, /plugin_auth_device_not_granted[\s\S]*connector_auth_required/)
    assert.doesNotMatch(state.result, /synthetic_session_expired|private-provider-detail/)
    assert.equal(state.requests, 1)
    assert.equal(state.continuations.length, 0)
    const original = taskId(await snapshot())
    assert.ok(original, 'Expected the blocked command to belong to an active task')
    await captureScreenshot(control, 'plugin-auth-sdk-required.png', 'body')
    await rm(approved + '.pending')
    await control.command('waitFor', 'body', {
      text: `${state.prompt} completed`,
      timeoutMs: 20000,
    })
    assert.match(state.retryResult, /cloud-account-updated/)
    assert.equal(state.requests, 1)
    assert.equal(state.continuations.length, 1)
    const resumed = await snapshot()
    assert.equal(taskId(resumed), original)
    assert.ok(!resumed.testIds.includes('connector-auth-card'))
    assert.equal(retried.continuations.length, 0)
    await captureScreenshot(control, 'plugin-auth-sdk-resumed.png', 'body')
    state.completed = true
  } finally {
    for (const suffix of ['.first', '.pending', '.renew', '.rotated']) {
      await rm(approved + suffix, { force: true })
    }
  }
}

export async function sendOrdinaryChat({ control, ordinaryPrompt, getOrdinaryRequests }) {
  const before = getOrdinaryRequests()
  const message = `${ordinaryPrompt} #${before + 1}`
  const newMessageSelector = await newConversationMessageSelector(control)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: message })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await control.command('waitFor', newMessageSelector, {
    text: `${message} completed`,
  })
  await control.command('waitFor', 'body', {
    text: `${message} completed`,
    // Observe beyond the real provider's one-second polling interval.
    stableMs: 1500,
  })
  assert.equal(getOrdinaryRequests(), before + 1, 'Ordinary chat was blocked or sent twice')
}

async function readChatMcpSession(executorLog, taskId, from) {
  const log = await readFile(executorLog, 'utf8')
  const resume = log
    .slice(from)
    .split('\n')
    .find(
      line =>
        line.includes(`codex shared thread request finished task_id=${taskId} `) &&
        line.includes(' operation=thread/resume ')
    )
  const threadId = resume?.match(/ thread_id=(\S+)/)?.[1]
  assert.ok(threadId, 'Ordinary chat did not resume the expected Codex task')
  const starts = log
    .split('\n')
    .filter(
      line =>
        line.includes('codex MCP startup status ') &&
        line.includes(` thread_id=${threadId} `) &&
        line.includes(' server_name=wework_browser status=ready ')
    ).length
  assert.ok(starts, 'No ready browser MCP session on the ordinary chat thread')
  return { threadId, starts, offset: log.length }
}

export async function verifyConversationQrAuthorization({
  control,
  installedId,
  slug,
  ordinaryPrompt,
  authModel,
  getOrdinaryRequests,
  qrApproval,
  captureScreenshot,
  homePath,
  pluginRoots,
  executorLog,
  waitForValue,
}) {
  const eventsPath = join(homePath, 'conversation-qr-events.jsonl')
  const readEvents = async () =>
    (await readFile(eventsPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
  const logout = () =>
    control.command('localConnectorAuth', 'body', {
      value: JSON.stringify({
        pluginKey: slug,
        connectorSlug: 'conversation-qr',
        action: 'logout',
      }),
    })
  const readTestIds = async () => JSON.parse(await control.command('snapshot', 'body')).testIds
  const assertNoCard = async message => {
    assert.ok(!(await readTestIds()).includes('connector-auth-card'), message)
  }
  const assertNoContinuation = () => {
    for (const state of authModel.cases.values()) {
      assert.equal(state.requests, 1, 'Authorization replayed an original plugin prompt')
      assert.equal(
        state.continuations.length,
        state.completed ? 1 : 0,
        `An obsolete authorization continued ${state.prompt}`
      )
    }
  }
  const sendOrdinary = async () => {
    await sendOrdinaryChat({ control, ordinaryPrompt, getOrdinaryRequests })
    assertNoContinuation()
    await assertNoCard('Stale authorization blocked ordinary chat')
  }
  const beginOnUse = async (name, connectorSlug) => {
    await logout()
    const state = authModel.begin(name, connectorSlug)
    await control.command('click', testId('new-chat-button'))
    await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
    // The authorization model fixture speaks Responses, independent of catalog arrival order.
    await selectE2EModel(control)
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: state.prompt })
    const beforeSelection = await readEvents()
    await openComposerPluginPicker(control)
    const picker = testId('composer-plugin-picker')
    await control.command('fill', `${picker} ${testId('composer-plugin-picker-search')}`, {
      value: slug,
    })
    await control.command(
      'clickWhenEnabled',
      `${picker} ${testId(`composer-plugin-picker-item-plugin:${slug}`)}`,
      {
        visible: true,
        timeoutMs: 10_000,
      }
    )
    await control.command('waitFor', testId('composer-plugin-chip-' + slug))
    await assertNoCard('Selecting a plugin opened authorization before a tool required it')
    await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
    // A new conversation creates its own Runtime task before Codex can send the first request.
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
      text: state.prompt,
    })
    await waitForWorkbenchDebugState(
      control,
      snapshot => Boolean(currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId),
      'The first plugin message did not create a Runtime task'
    )
    await waitForValue(
      () => state.requests,
      count => count === 1,
      10_000,
      () =>
        `The first plugin message did not reach its model fixture exactly once: ${JSON.stringify(
          [...authModel.cases.entries()].map(([caseName, item]) => [caseName, item.requests])
        )}`
    )
    assert.equal(await control.command('getValue', ACTIVE_COMPOSER_SELECTOR), '')
    await assertNoCard('Plugin message was checked before the model returned an auth error')
    assert.deepEqual(await readEvents(), beforeSelection, 'Plugin selection or send probed auth')
    return state
  }
  const approve = async state => {
    await writeFile(qrApproval, 'approved')
    await control.command('waitFor', 'body', { text: `${state.prompt} completed` })
    state.completed = true
    assert.equal(state.requests, 1, 'Authorization resent the original plugin message')
    assert.equal(state.continuations.length, 1, 'Authorization did not continue exactly once')
    assert.ok(CONTINUATIONS.includes(state.continuations[0]), 'Unexpected continuation prompt')
    await assertNoCard('QR card remained after authorization')
  }

  const failurePath = join(homePath, 'conversation-qr-fail')
  const qrPhase = join(homePath, 'conversation-qr-phase')
  const healthFailure = join(homePath, 'conversation-qr-health-fail')
  const manifests = []
  for (const root of new Set(pluginRoots)) {
    const path = join(root, '.codex-plugin/plugin.json')
    manifests.push({ path, original: await readFile(path, 'utf8') })
  }
  try {
    // Use the real installed package, manifest reader, packaged auth CLI and QR
    // session. Only the model response is held until the first send is verified.
    for (const action of ['cancel', 'ordinary', 'switch', 'resume']) {
      const state = await beginOnUse(action)
      state.release()
      await control.command('waitFor', testId('connector-auth-qr'))
      assert.equal(state.requests, 1)
      assert.equal(state.continuations.length, 0)
      await captureScreenshot(control, `plugin-auth-conversation-${action}-qr.png`, 'body')
      if (action === 'resume') {
        await control.command('click', testId('connector-auth-qr-toggle'))
        await control.command('waitFor', testId('connector-auth-qr'), { visible: false })
        await control.command('click', testId('connector-auth-qr-toggle'))
        await control.command('waitFor', testId('connector-auth-qr'))
        const unsentDraft = 'Unsent follow-up while plugin authorization is pending'
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: unsentDraft })
        await approve(state)
        await control.command('waitFor', testId('connector-auth-completed'))
        assert.equal(
          await control.command('getValue', ACTIVE_COMPOSER_SELECTOR),
          unsentDraft,
          'Authorization continuation discarded an unsent composer draft'
        )
        continue
      }
      if (action === 'cancel') {
        await control.command('click', testId('connector-auth-cancel'))
        assert.equal(
          await control.command('getValue', ACTIVE_COMPOSER_SELECTOR),
          '',
          'Cancelling authorization restored a message that was already sent'
        )
        await writeFile(qrApproval, 'approved')
      }
      if (action === 'switch') {
        await control.command('click', testId('new-chat-button'))
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
        await selectE2EModel(control)
        await writeFile(qrApproval, 'approved')
      }
      if (action === 'ordinary') {
        const snapshot = JSON.parse(
          await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
        )
        const taskId = currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId
        assert.ok(taskId, 'No active task for the ordinary chat follow-ups')
        const offset = (await readFile(executorLog, 'utf8')).length
        await sendOrdinary()
        const session = await readChatMcpSession(executorLog, taskId, offset)
        // Late approval of the replaced authorization must not resume old work.
        await writeFile(qrApproval, 'approved')
        await sendOrdinary()
        const resumed = await readChatMcpSession(executorLog, taskId, session.offset)
        assert.equal(resumed.threadId, session.threadId, 'Ordinary chat replaced the Codex thread')
        assert.equal(
          resumed.starts,
          session.starts,
          'Ordinary chat with an installed managed plugin restarted the browser MCP session'
        )
      } else {
        await sendOrdinary()
      }
    }
    // The command and model expose no login marker. Only the native execution
    // rejection can open this card. Keep the QR provider pending until cancel.
    const pending = join(homePath, 'scoped-qr-approved.pending')
    await writeFile(pending, 'pending')
    try {
      const managed = await beginOnUse('managed-command', 'scoped-qr')
      managed.command = managedReadCommand(installedId, 'read')
      managed.release()
      await control.command('waitFor', testId('connector-auth-card'), { timeoutMs: 15000 })
      assert.match(managed.result, /plugin_auth_device_not_granted/)
      await captureScreenshot(control, 'plugin-auth-managed-required.png', 'body')
      await control.command('clickWhenEnabled', testId('connector-auth-cancel'))
      await sendOrdinary()
    } finally {
      await rm(pending, { force: true })
    }

    // Failure comes from the actual packaged provider, never from mocked IPC.
    await writeFile(failurePath, 'fail')
    const failedStart = await beginOnUse('start-failure')
    failedStart.release()
    await control.command('waitFor', testId('connector-auth-error'), {
      text: 'E2E_QR_START_FAILED',
    })
    assert.equal(failedStart.requests, 1)
    assert.equal(failedStart.continuations.length, 0)
    await rm(failurePath)
    await control.command('clickWhenEnabled', testId('connector-auth-retry'))
    await control.command('waitFor', testId('connector-auth-qr'))
    await writeFile(qrPhase, 'scanned')
    await control.command('waitFor', testId('connector-auth-scanned'))
    assert.ok(!(await readTestIds()).includes('connector-auth-qr'), 'Scanned code still visible')
    await writeFile(qrPhase, 'expired')
    await control.command('waitFor', testId('connector-auth-retry'))
    assert.ok(!(await readTestIds()).includes('connector-auth-qr'), 'Expired code still visible')
    assert.equal(failedStart.continuations.length, 0)
    await rm(qrPhase)
    await control.command('clickWhenEnabled', testId('connector-auth-retry'))
    await control.command('waitFor', testId('connector-auth-qr'))
    await control.command('click', testId('connector-auth-cancel'))
    await sendOrdinary()

    const discussion = await beginOnUse('authorization-code-discussion')
    discussion.release()
    await control.command('waitFor', 'body', {
      text: 'Authorization code discussion completed.',
      stableMs: 1000,
    })
    await assertNoCard('Discussing the authorization parser opened a login card')
    assert.ok(
      !(await readTestIds()).includes('chat-input-error'),
      'Discussing the authorization parser displayed an error notice'
    )
    assertNoContinuation()

    await writeFile(healthFailure, 'fail')
    const failedHealth = await beginOnUse('health-failure')
    failedHealth.release()
    await control.command('waitFor', testId('chat-input-error'), {
      text: '无法确认插件登录状态',
    })
    assert.equal(await control.command('getValue', ACTIVE_COMPOSER_SELECTOR), '')
    await assertNoCard('Health errors were treated as logout')
    assertNoContinuation()
    await control.command('waitFor', testId('chat-input-error'), { text: slug })
    await control.command('clickWhenEnabled', testId('dismiss-chat-input-error'))
    await waitForValue(
      readTestIds,
      ids => !ids.includes('chat-input-error'),
      10_000,
      () => 'The plugin health error notice remained visible after dismissal'
    )
    assert.equal(await control.command('getValue', ACTIVE_COMPOSER_SELECTOR), '')
    await rm(healthFailure)
    await sendOrdinary()
    await captureScreenshot(control, 'plugin-auth-failure-navigation-recovery.png', 'body')

    // Upgrade the isolated package after selection. The runtime error names
    // the new connector, so real health/start must resolve its current metadata.
    const replacement = await beginOnUse('metadata-replacement', 'conversation-qr-local')
    for (const { path, original } of manifests) {
      const manifest = JSON.parse(original)
      const connector = manifest.connectors.find(item => item.slug === 'conversation-qr')
      assert.ok(connector, 'Expected the original local connector')
      manifest.version = '2.0.0'
      connector.slug = 'conversation-qr-local'
      connector.displayName = 'Conversation QR upgraded'
      for (const action of ['health', 'start', 'poll', 'logout']) {
        connector.localAuth[action].push('replacement-v2')
      }
      await writeFile(path, JSON.stringify(manifest))
    }
    replacement.release()
    await control.command('waitFor', testId('connector-auth-qr'))
    const replacementEvents = await readEvents()
    for (const action of ['health', 'start']) {
      assert.ok(
        replacementEvents.some(
          event => event.action === action && event.revision === 'replacement-v2'
        ),
        `Authorization used stale ${action} metadata after the package upgrade`
      )
    }
    await approve(replacement)
    assertNoContinuation()
    await captureScreenshot(control, 'plugin-auth-replaced-connector-connected.png', 'body')
  } finally {
    for (const state of authModel.cases.values()) state.release()
    for (const { path, original } of manifests) await writeFile(path, original)
    await rm(failurePath, { force: true })
    await rm(qrPhase, { force: true })
    await rm(healthFailure, { force: true })
    await logout()
  }
}

async function newConversationMessageSelector(control) {
  const selector =
    '[data-workspace-tab-content][aria-hidden="false"] ' +
    `${ACTIVE_WORKBENCH_SELECTOR}[data-active-workbench-pane="true"] ` +
    '[data-testid="message-assistant"][data-message-id]'
  const { location } = JSON.parse(await control.command('snapshot', 'body'))
  const { searchParams } = new URL(location)
  const deviceId = searchParams.get('deviceId')
  const taskId = searchParams.get('taskId')
  if (!deviceId || !taskId) return selector
  const messages = JSON.parse(
    await control.command('getRuntimeConversationMessages', 'body', {
      value: JSON.stringify({ deviceId, taskId }),
    })
  )
  // Prior turns can contain the same completion text as the next request.
  return messages.reduce(
    (current, message) => `${current}:not([data-message-id=${JSON.stringify(message.id)}])`,
    selector
  )
}
