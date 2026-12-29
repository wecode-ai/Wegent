// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Desktop connector authorization checkpoint.
 *
 * The conversation hits a connector that needs authorization, the card opens
 * the provider consent page in the system browser, the user grants access,
 * and the real backend callback lets the blocked step continue once.
 */

import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  CONNECTOR_OAUTH_SLUG,
  startConnectorOAuthProvider,
} from '../modules/connector-oauth-provider.mjs'
import { assistantConnectorReply } from '../modules/assistant-connector-market.mjs'
import { verifyConnectorAccountSwitch } from '../modules/connector-account-switch.mjs'
import { startCredentialCatalog } from '../modules/connector-credentials.mjs'
import { prepareExternalBrowserFixture } from '../modules/external-browser-fixture.mjs'
import { waitForBlankConversation } from '../modules/memory-tool-flows.mjs'
import { selectDesktopView } from '../modules/workbench-navigation.mjs'
import { waitForConnectorNativeTurn } from '../modules/connector-native-turn.mjs'
import { reloadMainWindow, waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  openPlugin,
  requestPluginExecutor,
  testId,
  until,
} from '../modules/plugin-regression-fixture.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  requestAdvertisesProgrammaticExec,
  requestToolSearchResults,
  responseCompleted,
  responseCreated,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import { wireDeclarations } from '../modules/model-wire-contract.mjs'

const PROMPT = 'WEWORK_DESKTOP_E2E_CONNECTOR_OAUTH_PROMPT'
const RESUME_COMPLETION = 'WEWORK_DESKTOP_E2E_CONNECTOR_OAUTH_RESUMED'
const TOOL_PROMPT = 'WEWORK_DESKTOP_E2E_CONNECTOR_OAUTH_CALL'
const TOOL_COMPLETION = 'WEWORK_DESKTOP_E2E_CONNECTOR_OAUTH_TOOL_COMPLETED'
const TOOL_CALL_ID = 'connector-oauth-real-echo'
const LAZY_PROMPT = 'WEWORK_DESKTOP_E2E_CONNECTOR_LAZY_CALL'
const LAZY_COMPLETION = 'WEWORK_DESKTOP_E2E_CONNECTOR_LAZY_COMPLETED'
const LAZY_DISCOVERY_ID = 'connector-lazy-discover'
const LAZY_CALL_ID = 'connector-lazy-echo'
// Native Code Mode exposes this hyphenated connector slug with underscores.
const CONNECTOR_TOOL_NAME = `mcp__wegent_apps__${CONNECTOR_OAUTH_SLUG.replaceAll('-', '_')}__echo`
const CONNECTOR_PLUGIN_SLUG = 'desktop-connector-oauth-plugin'
/** `workbench.plugins_local_auth_resume_prompt` in both shipped locales. */
const RESUME_FRAGMENTS = ['blocked by authorization', '因授权中断']

function writeReply(response, responseId, text) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(
    createSse([responseCreated(responseId), assistantMessage(text), responseCompleted(responseId)])
  )
}

/** The newest message of one model request, as text. */
function lastInputText(body) {
  const input = Array.isArray(body.input) ? body.input.at(-1) : body.input
  const message = Array.isArray(body.messages) ? body.messages.at(-1) : null
  return JSON.stringify(input ?? message ?? '')
}

function isResumeRequest(body) {
  const text = lastInputText(body)
  return RESUME_FRAGMENTS.some(fragment => text.includes(fragment))
}

function toolRequestDiagnostic(body, sequence) {
  const input = Array.isArray(body.input) ? body.input : []
  const searchInput = input.filter(item => item.call_id === `${TOOL_CALL_ID}-search`)
  const searchOutput = toolOutputText({ input: searchInput }, `${TOOL_CALL_ID}-search`)
  const declarations = wireDeclarations(
    { tools: Array.isArray(body.tools) ? body.tools : [], input },
    'responses'
  )
  return {
    sequence,
    requestKind: codexRequestKind(body) ?? null,
    hasCurrentTools: Object.hasOwn(body, 'tools'),
    execDeclarations: declarations
      .filter(tool => ['exec', 'functions__exec'].includes(tool.name))
      .map(tool => ({ type: tool.type, name: tool.name, namespace: tool.namespace ?? null })),
    searchOutputPresent: searchOutput != null,
    searchOutputLength: searchOutput?.length ?? 0,
    searchOutputSignals: [
      'Discovery must select between one and eight real native capabilities',
      'Native capability is missing or ambiguous',
      'ReferenceError',
      'SyntaxError',
      'Script failed',
    ].filter(signal => searchOutput?.includes(signal)),
    discoveredNamespaces: requestToolSearchResults({ input: searchInput }).map(namespace => ({
      name: namespace.name,
      toolNames: (namespace.tools ?? []).map(tool => tool.name),
    })),
    invocationOutputPresent: requestContainsToolOutput(body, TOOL_CALL_ID),
    responseMode: null,
    responseItems: [],
  }
}

export async function installAndReconnectExpiredConnector(
  control,
  { provider, resultDir, publishPluginRelease, appDevice, api, uiTimeoutMs }
) {
  // Installation can refresh the expired grant before its detail opens.
  // Count the complete install-to-consent flow, including that automatic attempt.
  const refreshBefore = provider.refreshRequests
  const authorizeBefore = provider.authorizeRequests
  const tokenBefore = provider.tokenRequests
  const pluginRoot = join(resultDir, 'connector-oauth-plugin')
  await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
  await writeFile(
    join(pluginRoot, '.codex-plugin/plugin.json'),
    `${JSON.stringify(
      {
        name: CONNECTOR_PLUGIN_SLUG,
        version: '1.0.0',
        description: 'Desktop connector authorization recovery fixture',
        connectors: [
          {
            slug: CONNECTOR_OAUTH_SLUG,
            displayName: 'Desktop connector OAuth',
            authPolicy: 'on_use',
          },
        ],
      },
      null,
      2
    )}\n`
  )
  const connectorPlugin = await publishPluginRelease({
    slug: CONNECTOR_PLUGIN_SLUG,
    version: '1.0.0',
    packageRoot: pluginRoot,
  })
  await api(
    `/api/plugins/marketplace/${connectorPlugin.pluginId}/install?device_id=${encodeURIComponent(
      appDevice.device_id
    )}`,
    { method: 'POST' }
  )
  await openPlugin(control, { slug: CONNECTOR_PLUGIN_SLUG })
  await control.command('clickWhenEnabled', testId('plugins-refresh-button'))
  const pluginRow = testId(`plugin-marketplace-row-${connectorPlugin.pluginId}`)
  await control.command('waitFor', pluginRow, {
    enabled: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', pluginRow)
  const manage = `[data-testid="plugin-connection-manage-connector:${CONNECTOR_OAUTH_SLUG}"]`
  await control.command('waitFor', manage, {
    enabled: true,
    timeoutMs: uiTimeoutMs,
  })

  await control.command('clickWhenEnabled', manage, {
    timeoutMs: uiTimeoutMs,
  })
  await until(
    () => api('/api/connector-apps'),
    apps => apps.find(app => app.slug === CONNECTOR_OAUTH_SLUG)?.connection.status === 'connected',
    'Provider consent did not restore the rejected connector grant',
    uiTimeoutMs
  )
  assert.equal(
    provider.refreshRequests,
    refreshBefore + 1,
    'The expired plugin connection must exercise exactly one rejected refresh'
  )
  assert.equal(
    provider.authorizeRequests,
    authorizeBefore + 1,
    'A rejected refresh must fall back to exactly one provider consent'
  )
  assert.equal(
    provider.tokenRequests,
    tokenBefore + 2,
    'The refresh and consent fallback must each reach the token endpoint once'
  )
  return { plugin: connectorPlugin, manage }
}

export async function createDesktopScenario({
  captureScreenshot,
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let backend
  let cloudEnvironment
  let provider
  let externalBrowser
  let connectorAppId = 0
  const modelRequests = []
  const toolRequestDiagnostics = []
  const lazyToolDiagnostics = []
  let staticReplySent = false
  let lazyReplySent = false
  let replySequence = 0
  let catalogAtResume = null
  let localSyncHold = null
  let accountSwitch = null
  let connectorPlugin = null

  async function api(path, { method = 'GET', body, authToken = backend.authToken } = {}) {
    const response = await fetch(`${backend.backendUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${authToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    assert.ok(response.ok, `${method} ${path} failed with HTTP ${response.status}: ${text}`)
    return text ? JSON.parse(text) : null
  }

  const catalog = await startCredentialCatalog()
  return {
    requiresCloudEnvironment: true,
    backendEnv: catalog.backendEnv,

    async prepareApp({ appEnvironment }) {
      externalBrowser = await prepareExternalBrowserFixture(resultDir, uiTimeoutMs)
      Object.assign(appEnvironment, externalBrowser.appEnvironment)
    },

    async prepareCloud(environment) {
      backend = environment
      provider = await startConnectorOAuthProvider()
      await api('/api/admin/setup-complete', { method: 'POST' })
      const app = await api('/api/admin/connector-apps', {
        method: 'POST',
        body: {
          slug: CONNECTOR_OAUTH_SLUG,
          name: 'Desktop connector OAuth',
          description: 'Provider-backed connector used by the desktop checkpoint.',
          transport: 'streamable-http',
          mcp_url: `${provider.url}/mcp`,
          auth_type: 'oauth2',
          oauth_scope: 'mcp.read',
          tool_allowlist: [],
        },
      })
      connectorAppId = app.id
    },

    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      modelRequests.push(body)
      const text = lastInputText(body)
      replySequence += 1
      if (assistantConnectorReply(body, response, replySequence)) return true
      if (JSON.stringify(body).includes(LAZY_PROMPT)) {
        const discoveryOutput = toolOutputText(body, `${LAZY_DISCOVERY_ID}-search`) ?? ''
        const availableNames = discoveryOutput.match(/"availableNames"\s*:\s*(\[[^\]]*\])/)
        lazyToolDiagnostics.push({
          sequence: replySequence,
          discoveryOutputPresent: Boolean(discoveryOutput),
          availableNames: availableNames ? JSON.parse(availableNames[1]) : [],
          declarations: wireDeclarations({ tools: body.tools, input: body.input }, 'responses').map(
            tool => ({ name: tool.name, namespace: tool.namespace ?? null })
          ),
        })
        if (requestContainsToolOutput(body, LAZY_CALL_ID)) {
          assert.ok(toolOutputText(body, LAZY_CALL_ID)?.includes('CONNECTOR-OAUTH-ECHO-OK'))
          writeReply(response, `connector-lazy-${replySequence}`, LAZY_COMPLETION)
          lazyReplySent = true
          return true
        }
        const discovered = requestContainsToolOutput(body, LAZY_DISCOVERY_ID)
        if (discovered) {
          const output = toolOutputText(body, LAZY_DISCOVERY_ID)
          assert.ok(output?.includes(`${CONNECTOR_OAUTH_SLUG}__echo`))
          assert.ok(output.includes('inputSchema'))
          assert.ok(output.includes('string'), 'Discovery must preserve the actual argument schema')
          assert.equal(
            provider.toolCalls.filter(call => call.arguments.value === LAZY_PROMPT).length,
            0
          )
        }
        const slug = CONNECTOR_OAUTH_SLUG.replaceAll('-', '_')
        const operation = discovered ? 'call' : 'discover'
        const codeMode = requestAdvertisesProgrammaticExec(body)
        // Native Code Mode folds the leading-underscore MCP name into its
        // server namespace; match the exact identity from ALL_TOOLS.
        const toolName = codeMode ? slug : `_wegent_${operation}__${slug}`
        const directToolName = codeMode
          ? `mcp__wegent_apps_wegent_${operation}__${slug}`
          : `mcp__wegent_apps__${toolName}`
        const selection = mcpToolRequestEvents(body, {
          toolName,
          argumentsValue: discovered ? { name: 'echo', arguments: { value: LAZY_PROMPT } } : {},
          directToolName,
          searchCallId: `${discovered ? LAZY_CALL_ID : LAZY_DISCOVERY_ID}-search`,
          toolCallId: discovered ? LAZY_CALL_ID : LAZY_DISCOVERY_ID,
        })
        const responseId = `connector-lazy-${replySequence}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(responseId),
            ...selection.events,
            responseCompleted(responseId),
          ])
        )
        return true
      }
      if (JSON.stringify(body).includes(TOOL_PROMPT)) {
        const diagnostic = toolRequestDiagnostic(body, replySequence)
        toolRequestDiagnostics.push(diagnostic)
        if (requestContainsToolOutput(body, TOOL_CALL_ID)) {
          assert.ok(
            toolOutputText(body, TOOL_CALL_ID)?.includes('CONNECTOR-OAUTH-ECHO-OK'),
            'The authorized local MCP call must return the upstream success marker'
          )
          diagnostic.responseMode = 'completion'
          writeReply(response, `connector-oauth-tool-${replySequence}`, TOOL_COMPLETION)
          staticReplySent = true
          return true
        }
        const responseId = `connector-oauth-tool-${replySequence}`
        let selection
        try {
          selection = mcpToolRequestEvents(body, {
            toolName: 'echo',
            argumentsValue: { value: TOOL_PROMPT },
            directToolName: CONNECTOR_TOOL_NAME,
            searchCallId: `${TOOL_CALL_ID}-search`,
            toolCallId: TOOL_CALL_ID,
          })
        } catch (error) {
          diagnostic.responseMode = 'failure'
          diagnostic.responseItems = []
          throw error
        }
        diagnostic.responseMode = selection.mode
        diagnostic.responseItems = selection.events
          .filter(event => event.type === 'response.output_item.done')
          .map(event => ({
            type: event.item.type,
            name: event.item.name,
            namespace: event.item.namespace ?? null,
          }))
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(responseId),
            ...selection.events,
            responseCompleted(responseId),
          ])
        )
        return true
      }
      if (isResumeRequest(body)) {
        // Ordering evidence: by the time the blocked step resumes, the backend
        // catalog must already expose the connector's tools.
        const installed = await api('/api/apps/installed')
        const app = installed.apps.find(item => item.slug === CONNECTOR_OAUTH_SLUG)
        catalogAtResume = {
          status: app?.connection?.status ?? 'missing',
          tools: (app?.tool_summaries ?? []).map(tool => tool.raw_tool_name),
        }
        writeReply(response, `connector-oauth-resume-${replySequence}`, RESUME_COMPLETION)
        return true
      }
      if (text.includes(PROMPT)) {
        // The runtime reports the blocked connector the way the proxy does:
        // the agent ends its turn with the authorization hint.
        writeReply(
          response,
          `connector-oauth-blocked-${replySequence}`,
          `connector_auth_required\nconnectorSlug=${CONNECTOR_OAUTH_SLUG}`
        )
        return true
      }
      return false
    },

    async verify(control) {
      await externalBrowser.start()
      await externalBrowser.navigate(`${provider.url}/browser-session`)
      // Prediction requests also carry the conversation text; keep the model
      // fixture answering only real turns.
      await control.command('setAppPreferences', 'body', {
        value: JSON.stringify({ replyPredictionsEnabled: false }),
      })
      const appDevice = await cloudEnvironment.waitForConnectedAppDevice()
      await selectE2EModel(control)
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
        { enabled: true, timeoutMs: uiTimeoutMs }
      )
      await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })

      // The first turn starts Codex and its MCP clients before it reaches the
      // model. Executor logs show this cold-start phase can exceed the UI step
      // budget. Observe the actual request under the runtime readiness budget,
      // then retain the normal ten-second deadline for rendering the card.
      await until(
        () => modelRequests.some(body => JSON.stringify(body).includes(PROMPT)),
        Boolean,
        'The initial connector turn never reached the model after runtime startup',
        workbenchReadyTimeoutMs
      )
      await control.command('waitFor', '[data-testid="cloud-connector-auth-card"]', {
        timeoutMs: uiTimeoutMs,
      })
      const blockedSnapshot = JSON.parse(
        await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
      )
      assert.ok(
        blockedSnapshot.testIds.includes('cloud-connector-auth-card'),
        'The blocked conversation must offer the connector authorization card'
      )

      // Barrier: hold the local executor's connector sync so the checkpoint
      // proves the continuation waits for the runtime to apply the app list
      // instead of resuming as soon as the cloud catalog is ready.
      await control.command('holdLocalExecutorRequests', 'body', {
        value: JSON.stringify({
          method: 'runtime.connectors.apps.sync',
          phase: 'before-dispatch',
        }),
      })
      provider.requireNextConsent()
      await control.command('clickWhenEnabled', '[data-testid="cloud-connector-auth-authorize"]', {
        timeoutMs: uiTimeoutMs,
      })
      const firstConsentUrl = await until(
        () => provider.consentUrl,
        Boolean,
        'Connector OAuth did not reuse the system browser provider session',
        uiTimeoutMs
      )
      // Cancel dismisses the card for this turn. A new attempt starts when a
      // subsequent turn reports that the connector still needs authorization.
      await control.command('focusMainWindow', 'body')
      await control.command('clickWhenEnabled', '[data-testid="cloud-connector-auth-cancel"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="cloud-connector-auth-card"]', {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(provider.tokenRequests, 0, 'Cancelling must not exchange an authorization code')
      assert.equal(modelRequests.filter(isResumeRequest).length, 0)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: `${PROMPT} retry` })
      await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR, {
        timeoutMs: uiTimeoutMs,
      })
      provider.requireNextConsent()
      await control.command('clickWhenEnabled', '[data-testid="cloud-connector-auth-authorize"]', {
        timeoutMs: uiTimeoutMs,
      })
      const consentUrl = await until(
        () => provider.consentUrl,
        url => Boolean(url) && url !== firstConsentUrl,
        'Connector OAuth did not start a second authorization round after cancellation',
        uiTimeoutMs
      )
      await externalBrowser.waitForPage(consentUrl, 'Allow connector')
      assert.equal(provider.tokenRequests, 0, 'Opening OAuth must not grant access before consent')
      assert.equal(modelRequests.filter(isResumeRequest).length, 0)
      await externalBrowser.click('#approve')
      await control.command('focusMainWindow', 'body')
      const held = JSON.parse(await control.command('awaitLocalExecutorRequestHold', 'body'))
      localSyncHold = held
      assert.equal(held?.method, 'runtime.connectors.apps.sync')
      assert.ok(held.heldCount > 0, 'The consent flow never reached the local connector sync')
      const waitingSnapshot = JSON.parse(
        await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
      )
      assert.ok(
        waitingSnapshot.testIds.includes('cloud-connector-auth-card'),
        'The blocked step resumed before the local executor applied the connector'
      )
      assert.equal(
        modelRequests.filter(isResumeRequest).length,
        0,
        'The continuation must not start while the local connector sync is held'
      )
      // Advance the real executor's revision for the same account while the
      // authorization round is held. Its stale app list must be rejected, and
      // a fresh retry must apply the connector before the task continues.
      const concurrentToken = await api('/api/connector-runtime/token', { method: 'POST' })
      const concurrentRevision = Date.now() * 1_000
      const concurrentSync = await requestPluginExecutor(control, 'runtime.connectors.configure', {
        apiBaseUrl: backend.backendUrl + '/api',
        connectorToken: concurrentToken.access_token,
        expiresAtMs: Date.now() + concurrentToken.expires_in * 1_000,
        syncRevision: concurrentRevision,
      })
      assert.equal(concurrentSync.status, 200)
      assert.equal(concurrentSync.payload.ok, true)
      assert.equal(concurrentSync.payload.result.configured, true)
      assert.notEqual(
        concurrentSync.payload.result.stale,
        true,
        'The concurrent same-account configuration must advance the executor revision'
      )
      localSyncHold = { ...held, concurrentRevision }
      await control.command('releaseLocalExecutorRequestHold', 'body')
      try {
        await control.command('waitFor', '[data-testid="cloud-connector-auth-card"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
      } catch (error) {
        // Keep the failure debuggable: the card only stays when the resume
        // barrier never confirmed the app, so capture that state directly.
        await captureScreenshot(
          control,
          'connector-oauth-stuck.png',
          ACTIVE_WORKBENCH_SELECTOR
        ).catch(() => undefined)
        throw new Error(
          `The card did not clear after releasing the local connector sync ` +
            `(hold=${JSON.stringify(localSyncHold)}, ` +
            `resumeRequests=${modelRequests.filter(isResumeRequest).length}): ` +
            `${error?.message ?? error}`
        )
      }
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: RESUME_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      assert.equal(
        provider.authorizeRequests,
        2,
        'Each authorization attempt must open consent once'
      )
      assert.equal(provider.tokenRequests, 1, 'The code exchange must run exactly once')

      assert.ok(catalogAtResume, 'The blocked step never resumed')
      assert.equal(
        catalogAtResume.status,
        'connected',
        `The catalog did not see the stored grant at resume time: ${JSON.stringify(catalogAtResume)}`
      )
      assert.ok(
        catalogAtResume.tools.length > 0,
        `The blocked step resumed before the tool catalog synced: ${JSON.stringify(catalogAtResume)}`
      )

      const resumes = modelRequests.filter(isResumeRequest)
      assert.equal(resumes.length, 1, 'Authorization must resume the blocked step once')
      const resumedText = lastInputText(resumes[0])
      assert.ok(
        !resumedText.includes(PROMPT),
        'Resuming must not replay the original request as a new message'
      )

      const installed = await api('/api/apps/installed')
      const app = installed.apps.find(item => item.slug === CONNECTOR_OAUTH_SLUG)
      assert.equal(app?.connection.status, 'connected', 'The backend must store the grant')

      // An expired grant whose refresh is rejected must still recover through
      // provider consent from the installed plugin detail. Recreate the grant
      // through the real OAuth provider so it carries a renewable token.
      provider.setAccessTokenTtl(1)
      const expiredSession = await api(
        `/api/connector-apps/${CONNECTOR_OAUTH_SLUG}/oauth/sessions`,
        { method: 'POST' }
      )
      const expiredConsent = await fetch(expiredSession.authorize_url, { redirect: 'manual' })
      assert.equal(expiredConsent.status, 302)
      const expiredCallback = await fetch(expiredConsent.headers.get('location'))
      assert.equal(expiredCallback.status, 200)
      await until(
        () => api('/api/connector-apps'),
        apps =>
          apps.find(app => app.slug === CONNECTOR_OAUTH_SLUG)?.connection.status === 'expired',
        'The short-lived connector grant never expired',
        uiTimeoutMs
      )
      provider.setAccessTokenTtl(3600)
      provider.rejectRefresh(true)

      const recovery = await installAndReconnectExpiredConnector(control, {
        provider,
        resultDir,
        publishPluginRelease: async options => {
          connectorPlugin = await cloudEnvironment.publishPluginRelease(options)
          return connectorPlugin
        },
        appDevice,
        api,
        uiTimeoutMs,
      })
      const { manage } = recovery
      await control.command('waitFor', `${manage}:not([disabled])`, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="plugin-detail-action-error"]')
        ),
        0,
        'A rejected refresh must not leave a plugin authorization error'
      )
      await control.command('clickWhenEnabled', manage, { timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        `[data-testid="connector-connection-${CONNECTOR_OAUTH_SLUG}"]`,
        { timeoutMs: uiTimeoutMs }
      )
      // Routing the plugin tab to / would create a temporary second task workspace.
      // Start the turn in Tasks so reload restores the same conversation.
      const leaveSettings = async () => {
        await control.command('clickWhenEnabled', testId('settings-back-button'), { visible: true })
        await control.command('waitFor', testId('settings-back-button'), { visible: false })
      }
      await leaveSettings()
      await selectDesktopView(control, 'task', uiTimeoutMs)
      await control.command('clickWhenEnabled', testId('new-chat-button'), { visible: true })
      await waitForBlankConversation(control, ACTIVE_COMPOSER_SELECTOR)

      // A catalog entry is not execution evidence. Send one new model turn
      // through the actual Codex -> local MCP -> backend -> upstream path.
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: TOOL_PROMPT })
      await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR, {
        timeoutMs: uiTimeoutMs,
      })
      await waitForConnectorNativeTurn(control, {
        completion: TOOL_COMPLETION,
        replySent: () => staticReplySent,
        modelResponseTimeoutMs,
        uiTimeoutMs,
      })
      assert.deepEqual(provider.toolCalls, [{ name: 'echo', arguments: { value: TOOL_PROMPT } }])
      const completedTask = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const taskId = completedTask.pane?.currentRuntimeTask?.taskId
      assert.ok(taskId, 'The real static tool call must belong to a runtime task')

      const waitForConnectorTask = (stage, timeoutMs) =>
        waitForWorkbenchDebugState(
          control,
          snapshot =>
            snapshot.pane?.currentRuntimeTask?.taskId === taskId &&
            snapshot.pane?.transcript?.loading === false &&
            snapshot.pane?.status?.taskExecution?.continuable === true,
          `The completed connector task did not restore ${stage}`,
          timeoutMs
        )

      const synchronizeMode = async mode => {
        const authorizationRequests = provider.authorizeRequests
        await api(`/api/admin/connector-apps/${connectorAppId}`, {
          method: 'PATCH',
          body: { tool_loading_mode: mode },
        })
        // A connected grant has no refresh action. Reloading exercises the
        // bridge's real catalog synchronization without changing authorization.
        await reloadMainWindow(control, `The workbench did not reload for ${mode} mode`)
        // Settings captures its return path from the mounted workspace session.
        await waitForConnectorTask('before opening settings', workbenchReadyTimeoutMs)
        await control.command('navigate', 'body', { value: '/settings/external-systems' })
        await control.command('waitFor', testId(`connector-connection-${CONNECTOR_OAUTH_SLUG}`), {
          text: '已连接',
        })
        await until(
          async () => {
            const status = await requestPluginExecutor(control, 'runtime.connectors.status')
            assert.equal(status.status, 200)
            assert.equal(status.payload.ok, true)
            return status.payload.result.apps.find(app => app.slug === CONNECTOR_OAUTH_SLUG)
          },
          app => app?.toolLoadingMode === mode,
          `The local connector never applied ${mode} mode`
        )
        assert.equal(
          provider.authorizeRequests,
          authorizationRequests,
          'Changing tool loading mode must not require new provider consent'
        )
      }
      await synchronizeMode('lazy')
      await leaveSettings()
      await waitForConnectorTask('after the mode change', uiTimeoutMs)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: TOOL_COMPLETION,
        }
      )
      await selectE2EModel(control, undefined, undefined, ACTIVE_WORKBENCH_SELECTOR)
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: LAZY_PROMPT })
      await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR, {
        timeoutMs: uiTimeoutMs,
      })
      await waitForConnectorNativeTurn(control, {
        completion: LAZY_COMPLETION,
        replySent: () => lazyReplySent,
        modelResponseTimeoutMs,
        uiTimeoutMs,
      })
      assert.deepEqual(
        provider.toolCalls.filter(call => call.arguments.value === LAZY_PROMPT),
        [{ name: 'echo', arguments: { value: LAZY_PROMPT } }]
      )
      await synchronizeMode('static')
      await leaveSettings()

      await captureScreenshot(control, 'connector-oauth.png', ACTIVE_WORKBENCH_SELECTOR)
      assert.ok(connectorAppId > 0)
      accountSwitch = await verifyConnectorAccountSwitch({
        control,
        backend,
        api,
        captureScreenshot,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        slug: CONNECTOR_OAUTH_SLUG,
        mcpUrl: `${provider.url}/mcp`,
        authorizeFromSettings: async () => {
          const authorize = testId(`connector-authorize-${CONNECTOR_OAUTH_SLUG}`)
          const cancel = testId(`connector-cancel-authorization-${CONNECTOR_OAUTH_SLUG}`)
          const initialTokenRequests = provider.tokenRequests
          const startConsent = async previousUrl => {
            provider.requireNextConsent()
            await control.command('clickWhenEnabled', authorize, { timeoutMs: uiTimeoutMs })
            const url = await until(
              () => provider.consentUrl,
              current => Boolean(current) && current !== previousUrl,
              'App connections did not open a new system browser consent page',
              uiTimeoutMs
            )
            await externalBrowser.waitForPage(url, 'Allow connector')
            return url
          }

          const cancelledUrl = await startConsent(provider.consentUrl)
          await control.command('focusMainWindow', 'body')
          await control.command('clickWhenEnabled', cancel, { timeoutMs: uiTimeoutMs })
          await control.command('waitFor', cancel, { visible: false, timeoutMs: uiTimeoutMs })
          await startConsent(cancelledUrl)
          assert.equal(
            provider.tokenRequests,
            initialTokenRequests,
            'Cancellation and retry must not exchange a code before user consent'
          )
          await externalBrowser.click('#approve')
          await control.command('focusMainWindow', 'body')
          await control.command('waitFor', testId(`connector-connection-${CONNECTOR_OAUTH_SLUG}`), {
            text: '已连接',
            timeoutMs: uiTimeoutMs,
          })
          assert.equal(provider.tokenRequests, initialTokenRequests + 1)
        },
      })
    },

    diagnostics() {
      return {
        modelRequests: modelRequests.length,
        staticReplySent,
        lazyReplySent,
        lazyToolDiagnostics,
        toolRequestDiagnostics:
          toolRequestDiagnostics.length <= 16
            ? toolRequestDiagnostics
            : [...toolRequestDiagnostics.slice(0, 4), ...toolRequestDiagnostics.slice(-12)],
        authorizeRequests: provider?.authorizeRequests ?? 0,
        tokenRequests: provider?.tokenRequests ?? 0,
        refreshRequests: provider?.refreshRequests ?? 0,
        toolCalls: provider?.toolCalls ?? [],
        catalogAtResume,
        localSyncHold,
        accountSwitch,
        connectorPlugin,
      }
    },

    async cleanup() {
      try {
        await externalBrowser?.dispose()
      } finally {
        await Promise.all([provider?.close(), catalog.close()])
      }
    },
  }
}
