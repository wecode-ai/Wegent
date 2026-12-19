import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { APIRequestContext, expect, Page, test } from '@playwright/test'
import {
  deleteProviderNativeKnowledgeFixture,
  PROVIDER_NATIVE_MARKERS,
} from '../../fixtures/provider-native-knowledge'
import { ProviderNativeKnowledgePage } from '../../pages/tasks/provider-native-knowledge.page'
import {
  CONNECTOR_OAUTH_ALLOWED_TOOL,
  CONNECTOR_OAUTH_TOOL_RESULT,
} from '../../utils/mock-connector-oauth-provider'
import {
  authHeaders,
  clearToolScenario,
  collectTaskToolCalls,
  configureDingTalkService,
  configureToolScenario,
  createProviderNativeResources,
  deleteProviderNativeResources,
  extractExternalKnowledgeRefs,
  extractTaskAnswer,
  getEmptyMcpToolLists,
  getMcpCalls,
  getScenarioModelBodies,
  getTask,
  modelRequestText,
  modelToolNames,
  openProviderNativeChat,
  PROVIDER_NATIVE_API_URL,
  PROVIDER_NATIVE_MOCK_URL,
  ProviderNativeResources,
  resetMockMcp,
  waitForTaskTerminal,
} from '../../utils/provider-native-test-support'

const TEST_PREFIX = `e2e-provider-state-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const DINGTALK_D1 = 'DING-D1-NATIVE-2026'
const READ_DOCUMENT_TOOL = 'wegent_kb_read_document_content'
const LIST_DOCUMENTS_TOOL = 'wegent_kb_list_documents'
const execFileAsync = promisify(execFile)

test.describe.configure({ mode: 'serial' })

test.describe('Provider-native binding state and contracts', () => {
  let resources: ProviderNativeResources
  const prompts = new Set<string>()

  test.beforeAll(async ({ request }) => {
    resources = await createProviderNativeResources(request, TEST_PREFIX)
  })

  test.beforeEach(async ({ page, request }) => {
    await resetMockMcp(request)
    await openProviderNativeChat(page, resources)
  })

  test.afterEach(async ({ request }) => {
    await Promise.all(
      [...prompts].map(prompt => clearToolScenario(request, prompt).catch(() => null))
    )
    prompts.clear()
    await configureDingTalkService(request, resources.token, 'docs', true).catch(() => null)
  })

  test.afterAll(async ({ request }) => {
    await deleteProviderNativeResources(request, resources)
  })

  test('E2E-A2-012 guides DingTalk MCP configuration without fallback and recovers', async ({
    page,
    request,
  }) => {
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.selectDingTalkDocuments(['doc-d1'])
    await configureDingTalkService(request, resources.token, 'docs', false)
    await request.post(`${PROVIDER_NATIVE_MOCK_URL}/clear-requests`)
    const missingPrompt = makePrompt('012-missing', '输出唯一断言标记。')
    const modalLink = 'wegent://modal/mcp-provider-config?provider=dingtalk&service=docs'
    const authorizationLink = 'wegent://modal/connector-oauth?slug=dingtalk_docs'
    await scenario(request, missingPrompt, [
      {
        responseContent: `当前会话还没有可用的钉钉文档 MCP。请点击 [打开钉钉文档授权](${authorizationLink}) 完成授权。没有已发布应用时，也可以 [打开钉钉文档 MCP 配置弹窗](${modalLink})。`,
      },
    ])
    const guidanceTask = await sendCurrentTask(page, request, missingPrompt)

    expect(await getMcpCalls(request)).toHaveLength(0)
    const missingBodies = await getScenarioModelBodies(request, missingPrompt)
    const missingRequestText = modelRequestText(missingBodies)
    const missingToolNames = modelToolNames(missingBodies)
    expect(missingBodies.length).toBeGreaterThan(0)
    expect(missingRequestText).toContain('These apps need authorization')
    expect(missingRequestText).toContain(authorizationLink)
    expect(missingRequestText).toContain('Do not claim access before authorization')
    expect(missingToolNames.some(name => name.includes('dingtalk-docs'))).toBe(false)
    expect(missingToolNames.some(name => /knowledge_search$/.test(name))).toBe(false)
    expect(extractTaskAnswer(guidanceTask)).toContain(modalLink)
    expect(extractTaskAnswer(guidanceTask)).not.toContain(DINGTALK_D1)
    const authorizationEntry = page.getByRole('link', { name: '打开钉钉文档授权' })
    await expect(authorizationEntry).toHaveAttribute('href', authorizationLink)
    await authorizationEntry.click()
    const connectorDialog = page.getByTestId('connector-oauth-dialog')
    await expect(connectorDialog).toBeVisible()
    await expect(connectorDialog.getByTestId('connector-oauth-authorize')).toBeEnabled()
    await connectorDialog.getByTestId('connector-oauth-cancel').click()
    await expect(connectorDialog).toBeHidden()
    await test.step('The personal MCP dialog works when the connector is absent', async () => {
      try {
        await setDingTalkDocsConnectorState('hide')
        const entry = page.getByRole('link', { name: '打开钉钉文档 MCP 配置弹窗' })
        await expect(entry).toHaveAttribute('href', modalLink)
        const [targetResponse] = await Promise.all([
          waitForAuthorizationTarget(page, 'docs'),
          entry.click(),
        ])
        expect(await targetResponse.json()).toEqual({ type: 'personal' })
        const dialog = page.getByRole('dialog')
        await expect(dialog).toBeVisible()
        await expect(page.getByTestId('dingtalk-docs-auth-mode-oauth')).toBeVisible()
        const oauthInput = page.getByTestId('dingtalk-mcp-dialog-url-input')
        await expect(oauthInput).toBeVisible()
        await expect(oauthInput).toHaveValue('')
        await expect(page.getByTestId('dingtalk-docs-oauth-connect')).toBeDisabled()
        await expect(page.getByTestId('save-dingtalk-mcp-dialog-button')).toBeDisabled()

        await oauthInput.fill(`${PROVIDER_NATIVE_MOCK_URL}/oauth/server/docs`)
        await expect(page.getByTestId('dingtalk-docs-oauth-connect')).toBeEnabled()
        await expect(page.getByTestId('save-dingtalk-mcp-dialog-button')).toBeDisabled()
        await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
      } finally {
        await setDingTalkDocsConnectorState('restore')
      }
    })

    await configureDingTalkService(request, resources.token, 'docs', true)
    const retryPrompt = makePrompt('012-retry', '输出唯一断言标记。')
    await scenario(request, retryPrompt, [
      toolStep('get_document_info', { nodeId: 'doc-d1' }),
      toolStep('get_document_content', { nodeId: 'doc-d1' }),
      { responseContent: DINGTALK_D1 },
    ])
    await page.goto(`/chat?teamId=${resources.teamId}`, { waitUntil: 'domcontentloaded' })
    await new ProviderNativeKnowledgePage(page).selectDingTalkDocuments(['doc-d1'])
    const retryTask = await sendCurrentTask(page, request, retryPrompt)
    expect(extractTaskAnswer(retryTask)).toBe(DINGTALK_D1)
  })

  test('shows Connector OAuth when a configured personal DingTalk MCP exposes no tools', async ({
    page,
    request,
  }) => {
    const prompt = '构建一个测试用的钉钉文档'
    await configureDingTalkService(request, resources.token, 'docs', true, '/mcp?service=empty')
    await scenario(request, prompt, [{ responseContent: 'The model must not write this reply.' }])

    const task = await sendCurrentTask(page, request, prompt)
    expect(await getEmptyMcpToolLists(request)).toBeGreaterThan(0)
    const action = page.getByRole('link', { name: '授权钉钉文档', exact: true })
    const href = 'wegent://modal/connector-oauth?slug=dingtalk_docs'
    expect(extractTaskAnswer(task)).toContain(href)
    expect(await getScenarioModelBodies(request, prompt)).toHaveLength(0)
    await expect(action).toHaveAttribute('href', href, { timeout: 5_000 })
    await expect(page.getByTestId('continue-connector-request')).toBeVisible({ timeout: 5_000 })

    await page.getByTestId('continue-connector-request').click()
    await expect(
      page.getByText(
        /^(?:请先完成所需连接器的授权，再继续本次请求。|Authorize the requested connectors before continuing\.)$/
      )
    ).toBeVisible({ timeout: 5_000 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(action).toHaveAttribute('href', href, { timeout: 5_000 })
    await expect(page.getByTestId('continue-connector-request')).toBeVisible({ timeout: 5_000 })
    await action.click()
    await expect(page.getByTestId('connector-oauth-authorize')).toBeEnabled({ timeout: 5_000 })
  })

  test('offers continuation when the model discovers it needs Connector OAuth', async ({
    page,
    request,
  }) => {
    const prompt = makePrompt('discovered-oauth', '我需要处理钉钉文档，能帮忙吗？')
    await configureDingTalkService(
      request,
      resources.token,
      'docs',
      true,
      '/unavailable-personal-mcp'
    )
    const href = 'wegent://modal/connector-oauth?slug=dingtalk_docs'
    await scenario(request, prompt, [
      { toolCalls: [{ toolName: 'load_skill', arguments: { skill_name: 'dingtalk-docs' } }] },
      { responseContent: `请先[打开钉钉文档授权](${href})。` },
    ])

    const task = await sendCurrentTask(page, request, prompt)
    expect(extractTaskAnswer(task)).toContain('connector_auth_required connectorSlug=dingtalk_docs')
    const action = page.getByRole('link', { name: '打开钉钉文档授权' })
    await expect(action).toHaveAttribute('href', href, { timeout: 5_000 })
    await expect(page.getByTestId('continue-connector-request')).toBeVisible({ timeout: 5_000 })
  })

  test('protocol integration authorizes and continues the original request while preserving a new draft', async ({
    page,
    request,
  }) => {
    const slug = `${TEST_PREFIX}-resume`
    const prompt = `Read from ${slug}`
    const draft = 'Separate unsent draft'
    const draftFilename = 'connector-unsent.csv'
    const completion = `Connector request completed: ${slug}`
    const headers = authHeaders(resources.token)
    const connector = await request.post(`${PROVIDER_NATIVE_API_URL}/api/admin/connector-apps`, {
      headers,
      data: {
        slug,
        name: 'Continuation protocol fixture',
        transport: 'streamable-http',
        mcp_url: `${PROVIDER_NATIVE_MOCK_URL}/connector-oauth/mcp`,
        auth_type: 'oauth2',
        oauth_scope: 'mcp.read',
        tool_loading_mode: 'static',
        tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL],
      },
      timeout: 10_000,
    })
    expect(connector.status(), await connector.text()).toBe(201)
    const { id: connectorId } = (await connector.json()) as { id: number }
    const knowledge = new ProviderNativeKnowledgePage(page)
    const attachmentIds: number[] = []
    let taskId: number | undefined
    const userTurns = (task: unknown) =>
      (
        task as { subtasks: Array<{ role: string; prompt?: string; contexts?: unknown[] }> }
      ).subtasks.filter(turn => turn.role === 'USER')

    const uploadAttachment = async (filename: string) => {
      const uploaded = page.waitForResponse(
        response =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/attachments/upload',
        { timeout: 10_000 }
      )
      await page.locator('input[type="file"][accept*=".csv"]').setInputFiles({
        name: filename,
        mimeType: 'text/csv',
        buffer: Buffer.from('label,value\nfixture,1\n'),
      })
      const response = await uploaded
      expect(response.status(), await response.text()).toBe(200)
      const body = (await response.json()) as { id: number; status: string }
      attachmentIds.push(body.id)
      expect(body.status).toBe('ready')
      await expect(page.getByTitle(filename, { exact: true })).toBeVisible({
        timeout: 5_000,
      })
      return body.id
    }

    try {
      const { knowledgeBase, otherKnowledgeBase, documents } = resources.fixture
      const originalAttachmentId = await uploadAttachment('connector-original.csv')
      await knowledge.selectDocuments(knowledgeBase.id, knowledgeBase.name, [documents.a1.id])
      const originalContexts = [
        expect.objectContaining({ context_type: 'attachment', id: originalAttachmentId }),
        expect.objectContaining({
          context_type: 'knowledge_base',
          knowledge_id: knowledgeBase.id,
          document_ids: [documents.a1.id],
        }),
      ]
      const toolName = `${slug}__${CONNECTOR_OAUTH_ALLOWED_TOOL}`
      await scenario(request, prompt, [
        toolStep(toolName, { value: prompt }),
        { responseContent: completion },
      ])
      await knowledge.sendMessage(prompt)
      taskId = await knowledge.waitForTaskId()
      const continueRequest = page.getByTestId('continue-connector-request')
      await expect(continueRequest).toBeVisible({ timeout: 15_000 })
      expect(await getScenarioModelBodies(request, prompt)).toHaveLength(0)
      const blockedTask = await getTask(request, resources.token, taskId)
      expect(userTurns(blockedTask)).toEqual([
        expect.objectContaining({ prompt, contexts: expect.arrayContaining(originalContexts) }),
      ])

      const input = page.getByTestId('message-input')
      await input.fill(draft)
      const draftAttachmentId = await uploadAttachment(draftFilename)
      await knowledge.selectWholeKnowledgeBase(otherKnowledgeBase.id, otherKnowledgeBase.name)
      const draftContext = page.getByTitle(otherKnowledgeBase.name, { exact: true })
      await expect(draftContext).toBeVisible()

      const authorization = page.locator(`a[href="wegent://modal/connector-oauth?slug=${slug}"]`)
      await authorization.click()
      const dialog = page.getByTestId('connector-oauth-dialog')
      const popupPromise = page.waitForEvent('popup', { timeout: 10_000 })
      await dialog.getByTestId('connector-oauth-authorize').click()
      const popup = await popupPromise
      await expect(popup.getByTestId('connector-oauth-result-success')).toBeVisible({
        timeout: 15_000,
      })
      await expect(dialog).toBeHidden({ timeout: 10_000 })
      await popup.close()
      expect(await getScenarioModelBodies(request, prompt)).toHaveLength(0)

      await continueRequest.click()
      await expect(page.getByText(completion, { exact: true })).toBeVisible({ timeout: 25_000 })
      expect(await knowledge.waitForTaskId()).toBe(taskId)
      await waitForTaskTerminal(resources.token, taskId, /^COMPLETED$/)
      const task = await getTask(request, resources.token, taskId)
      const turns = userTurns(task)
      expect(turns.map(turn => turn.prompt)).toEqual([prompt, prompt])
      const continuedContexts = turns.at(-1)?.contexts
      expect(continuedContexts).toEqual(expect.arrayContaining(originalContexts))
      expect(continuedContexts).not.toContainEqual(
        expect.objectContaining({ id: draftAttachmentId })
      )
      expect(continuedContexts).not.toContainEqual(
        expect.objectContaining({ knowledge_id: otherKnowledgeBase.id })
      )
      const calls = collectTaskToolCalls(task).filter(call => call.name.endsWith(toolName))
      expect(calls).toHaveLength(1)
      expect(calls[0].input).toEqual({ value: prompt })
      expect(JSON.stringify(calls[0].output)).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
      expect(extractTaskAnswer(task)).toBe(completion)
      await expect(input).toHaveText(draft)
      await expect(page.getByTitle(draftFilename, { exact: true })).toBeVisible()
      await expect(draftContext).toBeVisible()
    } finally {
      await request.delete(`${PROVIDER_NATIVE_API_URL}/api/admin/connector-apps/${connectorId}`, {
        headers,
      })
      if (taskId) {
        await request.delete(`${PROVIDER_NATIVE_API_URL}/api/tasks/${taskId}`, { headers })
      }
      for (const id of attachmentIds) {
        await request.delete(`${PROVIDER_NATIVE_API_URL}/api/attachments/${id}`, { headers })
      }
    }
  })

  test('E2E-A2-029 opens ConnectorApp authorization from historical DingTalk links', async ({
    page,
    request,
  }) => {
    const links = [
      { service: 'docs', label: '配置钉钉文档', slug: 'dingtalk_docs' },
      { service: 'ai_table', label: '配置钉钉 AI 表格', slug: 'dingtalk_aitable' },
      { service: 'table', label: '配置钉钉表格', slug: 'dingtalk_sheet' },
    ].map(entry => ({
      ...entry,
      href: `wegent://modal/mcp-provider-config?provider=dingtalk&service=${entry.service}`,
    }))
    const prompt = makePrompt('029', '输出历史授权入口。')
    await scenario(request, prompt, [
      { responseContent: links.map(({ label, href }) => `[${label}](${href})`).join('\n\n') },
    ])
    await sendCurrentTask(page, request, prompt)

    const dialog = page.getByTestId('connector-oauth-dialog')
    for (const { service, label, slug, href } of links) {
      await test.step(`Resolve ${service} to ${slug}`, async () => {
        const entry = page.getByRole('link', { name: label, exact: true })
        await expect(entry).toHaveAttribute('href', href, { timeout: 5_000 })
        const [targetResponse] = await Promise.all([
          waitForAuthorizationTarget(page, service),
          entry.click(),
        ])
        expect(await targetResponse.json()).toEqual({ type: 'connector', slug })
        await expect(dialog.getByTestId('connector-oauth-authorize')).toBeEnabled({
          timeout: 5_000,
        })
        await expect(page.getByTestId('dingtalk-mcp-dialog-url-input')).toBeHidden()
        await dialog.getByTestId('connector-oauth-cancel').click()
        await expect(dialog).toBeHidden({ timeout: 5_000 })
      })
    }
  })

  test('E2E-A2-014 rejects every invalid external reference without mutating the Task', async ({
    page,
    request,
  }) => {
    const setupPrompt = makePrompt('014-setup', '只回复 READY。')
    await scenario(request, setupPrompt, [{ responseContent: 'READY' }])
    const task = await sendCurrentTask(page, request, setupPrompt)
    expect(extractTaskAnswer(task)).toBe('READY')
    const taskId = Number(new URL(page.url()).searchParams.get('taskId'))
    expect(taskId).toBeGreaterThan(0)
    const invalidRefs = [
      { provider: 'dingtalk', mode: 'all_accessible', id: 'space-d' },
      { provider: 'dingtalk', mode: 'explicit' },
      {
        provider: 'dingtalk',
        mode: 'explicit',
        id: 'space-d',
        target_type: 'database',
      },
    ]
    for (const ref of invalidRefs) {
      const response = await request.post(
        `${PROVIDER_NATIVE_API_URL}/api/tasks/${taskId}/external-knowledge-refs/remove`,
        {
          headers: authHeaders(resources.token),
          data: { ref },
        }
      )
      expect(response.status(), await response.text()).toBe(422)
    }
    const bindingsResponse = await request.get(
      `${PROVIDER_NATIVE_API_URL}/api/tasks/${taskId}/external-knowledge-refs`,
      { headers: authHeaders(resources.token) }
    )
    expect(bindingsResponse.status(), await bindingsResponse.text()).toBe(200)
    expect(await bindingsResponse.json()).toMatchObject({ items: [], total: 0 })
    expect(await getMcpCalls(request)).toHaveLength(0)
  })

  test('E2E-A2-015 persists then removes a DingTalk binding for subsequent turns', async ({
    page,
    request,
  }) => {
    const firstPrompt = makePrompt('015-bound', '只回复 BOUND。')
    await scenario(request, firstPrompt, [{ responseContent: 'BOUND' }])
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.selectDingTalkDocuments(['doc-d1'])
    await knowledge.sendMessage(firstPrompt)
    const taskId = await knowledge.waitForTaskId()
    await waitForTaskTerminal(resources.token, taskId)

    const beforeResponse = await request.get(
      `${PROVIDER_NATIVE_API_URL}/api/tasks/${taskId}/external-knowledge-refs`,
      { headers: authHeaders(resources.token) }
    )
    expect(beforeResponse.status(), await beforeResponse.text()).toBe(200)
    const before = (await beforeResponse.json()) as { items: Record<string, unknown>[] }
    expect(before.items).toHaveLength(1)

    const removeResponse = await request.post(
      `${PROVIDER_NATIVE_API_URL}/api/tasks/${taskId}/external-knowledge-refs/remove`,
      {
        headers: authHeaders(resources.token),
        data: { ref: before.items[0] },
      }
    )
    expect(removeResponse.status(), await removeResponse.text()).toBe(200)
    expect((await removeResponse.json()) as { total: number }).toMatchObject({ total: 0 })

    const secondPrompt = makePrompt('015-after-remove', '输出之前所选文档的唯一断言标记。')
    await scenario(request, secondPrompt, [{ responseContent: '当前没有已绑定的钉钉知识范围。' }])
    await page.goto(`/chat?teamId=${resources.teamId}&taskId=${taskId}`, {
      waitUntil: 'domcontentloaded',
    })
    const secondTask = await sendCurrentTask(page, request, secondPrompt, taskId)
    const bodies = await getScenarioModelBodies(request, secondPrompt)
    expect(modelRequestText(bodies)).not.toMatch(
      /<selected_knowledge_sources>[\s\S]*?<\/selected_knowledge_sources>/
    )
    expect(modelToolNames(bodies).some(name => name.includes('dingtalk-docs'))).toBe(false)
    expect(extractExternalKnowledgeRefs(secondTask)).toHaveLength(0)
    expect(await getMcpCalls(request)).toHaveLength(0)
    expect(extractTaskAnswer(secondTask)).toContain('没有已绑定')
  })

  test('E2E-A2-016 reuses one exact document binding on the next turn', async ({
    page,
    request,
  }) => {
    const firstPrompt = makePrompt('016-first', '输出唯一断言标记。')
    await scenario(request, firstPrompt, [
      toolStep(READ_DOCUMENT_TOOL, { document_id: resources.fixture.documents.a1.id }),
      { responseContent: PROVIDER_NATIVE_MARKERS.a1 },
    ])
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.selectDocuments(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name,
      [resources.fixture.documents.a1.id]
    )
    await knowledge.sendMessage(firstPrompt)
    const taskId = await knowledge.waitForTaskId()
    await waitForTaskTerminal(resources.token, taskId)

    const secondPrompt = makePrompt('016-second', '所选文档的核心设计第 5 点是什么？')
    await scenario(request, secondPrompt, [
      toolStep(READ_DOCUMENT_TOOL, { document_id: resources.fixture.documents.a1.id }),
      {
        responseContent:
          'Chat Shell 与 ClaudeCode 使用相同的 selected_knowledge_sources 提示词结构。',
      },
    ])
    await page.goto(`/chat?teamId=${resources.teamId}&taskId=${taskId}`, {
      waitUntil: 'domcontentloaded',
    })
    const task = await sendCurrentTask(page, request, secondPrompt, taskId)
    const bodies = await getScenarioModelBodies(request, secondPrompt)
    const selection = modelRequestText(bodies)
    expect(count(selection, '<resource ')).toBe(bodies.length)
    expect(selection).toContain(`resource_id="${resources.fixture.documents.a1.id}"`)
    expect(selection).not.toContain(`resource_id="${resources.fixture.documents.a2.id}"`)
    expect(extractTaskAnswer(task)).toContain('相同的 selected_knowledge_sources')
  })

  test('E2E-A2-017 atomically replaces a document selection with the whole knowledge base', async ({
    page,
    request,
  }) => {
    const prompt = makePrompt('017', '输出所选知识库中每份文档的唯一断言标记。')
    await scenario(request, prompt, [
      toolStep(LIST_DOCUMENTS_TOOL, { knowledge_base_id: resources.fixture.knowledgeBase.id }),
      {
        toolCalls: [
          resources.fixture.documents.a1,
          resources.fixture.documents.a2,
          resources.fixture.documents.a3,
        ].map(document => ({
          toolName: READ_DOCUMENT_TOOL,
          arguments: { document_id: document.id },
        })),
      },
      {
        responseContent: `${resources.fixture.documents.a1.name} ${PROVIDER_NATIVE_MARKERS.a1}\n${resources.fixture.documents.a2.name} ${PROVIDER_NATIVE_MARKERS.a2}\n${resources.fixture.documents.a3.name} ${PROVIDER_NATIVE_MARKERS.a3}`,
      },
    ])
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.selectDocuments(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name,
      [resources.fixture.documents.a1.id]
    )
    await knowledge.selectWholeKnowledgeBase(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name
    )
    const task = await sendCurrentTask(page, request, prompt)
    const text = modelRequestText(await getScenarioModelBodies(request, prompt))
    expect(text).toContain(`knowledge_base_id="${resources.fixture.knowledgeBase.id}"`)
    expect(text).not.toContain('<resource ')
    expect(
      collectTaskToolCalls(task).filter(call => call.name.endsWith(READ_DOCUMENT_TOOL))
    ).toHaveLength(3)
  })

  test('E2E-A2-018 atomically replaces a whole knowledge base with folder and document scopes', async ({
    page,
    request,
  }) => {
    const prompt = makePrompt('018', '按标题输出所选范围内每份文档的唯一断言标记。')
    await scenario(request, prompt, [
      toolStep(LIST_DOCUMENTS_TOOL, {
        knowledge_base_id: resources.fixture.knowledgeBase.id,
        folder_id: resources.fixture.folders.requirements.id,
      }),
      {
        toolCalls: [
          resources.fixture.documents.a1,
          resources.fixture.documents.a2,
          resources.fixture.documents.a3,
        ].map(document => ({
          toolName: READ_DOCUMENT_TOOL,
          arguments: { document_id: document.id },
        })),
      },
      {
        responseContent: `${resources.fixture.documents.a1.name} ${PROVIDER_NATIVE_MARKERS.a1}\n${resources.fixture.documents.a2.name} ${PROVIDER_NATIVE_MARKERS.a2}\n${resources.fixture.documents.a3.name} ${PROVIDER_NATIVE_MARKERS.a3}`,
      },
    ])
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.selectWholeKnowledgeBase(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name
    )
    await knowledge.selectWholeKnowledgeBase(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name
    )
    await knowledge.selectFolder(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name,
      resources.fixture.folders.requirements.id
    )
    await knowledge.selectDocuments(
      resources.fixture.knowledgeBase.id,
      resources.fixture.knowledgeBase.name,
      [resources.fixture.documents.a3.id]
    )
    const task = await sendCurrentTask(page, request, prompt)
    const text = modelRequestText(await getScenarioModelBodies(request, prompt))
    expect(text).toContain(`resource_id="${resources.fixture.folders.requirements.id}"`)
    expect(text).toContain(`resource_id="${resources.fixture.documents.a3.id}"`)
    expect(text).not.toContain('scope_type="knowledge_base"')
    const answer = extractTaskAnswer(task)
    for (const document of [
      resources.fixture.documents.a1,
      resources.fixture.documents.a2,
      resources.fixture.documents.a3,
    ]) {
      expect(answer).toContain(document.name)
    }
  })

  test('E2E-A2-026 returns a warning and no data for an unknown provider', async ({ request }) => {
    const internalToken = process.env.E2E_INTERNAL_SERVICE_TOKEN || ''
    expect(internalToken).toBeTruthy()
    const response = await request.post(
      `${PROVIDER_NATIVE_API_URL}/api/internal/knowledge/list-documents`,
      {
        headers: {
          Authorization: `Bearer ${internalToken}`,
          'Content-Type': 'application/json',
        },
        data: {
          user_id: 1,
          external_knowledge_refs: [
            { provider: 'unknown-provider', mode: 'explicit', id: 'unknown-kb' },
          ],
        },
      }
    )
    expect(response.status(), await response.text()).toBe(200)
    const body = (await response.json()) as { documents: unknown[]; warnings: string[] }
    expect(body.documents).toEqual([])
    expect(body.warnings).toContain('Knowledge provider is not registered: unknown-provider')
    expect(await getMcpCalls(request)).toHaveLength(0)
  })

  test('E2E-A2-027 escapes XML names while tools keep raw numeric IDs', async ({
    page,
    request,
  }) => {
    const kbName = `${TEST_PREFIX}-KB-<&"'>`
    const documentName = `${TEST_PREFIX}-Doc-<&"'>.md`
    const marker = 'WEGENT-XML-SPECIAL-2026'
    const kbResponse = await request.post(`${PROVIDER_NATIVE_API_URL}/api/knowledge-bases`, {
      headers: authHeaders(resources.token),
      data: {
        name: kbName,
        description: 'XML escaping E2E fixture',
        namespace: 'default',
        kb_type: 'classic',
        rag_config_mode: 'disabled',
        summary_enabled: false,
      },
    })
    expect([200, 201]).toContain(kbResponse.status())
    const kb = (await kbResponse.json()) as { id: number; name: string }
    let documentId: number | null = null
    try {
      const documentResponse = await request.post(
        `${PROVIDER_NATIVE_API_URL}/api/knowledge/documents`,
        {
          headers: authHeaders(resources.token),
          data: {
            knowledge_base_id: kb.id,
            name: documentName,
            source_type: 'text',
            content: `# XML 特殊字符\n\n唯一断言标记：${marker}`,
            file_extension: 'md',
            folder_id: 0,
          },
        }
      )
      expect([200, 201]).toContain(documentResponse.status())
      const document = (await documentResponse.json()) as { id: number }
      documentId = document.id
      const prompt = makePrompt('027', '输出唯一断言标记。')
      await scenario(request, prompt, [
        toolStep(READ_DOCUMENT_TOOL, { document_id: document.id }),
        { responseContent: marker },
      ])
      await openProviderNativeChat(page, resources)
      const knowledge = new ProviderNativeKnowledgePage(page)
      await knowledge.selectDocuments(kb.id, kb.name, [document.id])
      const task = await sendCurrentTask(page, request, prompt)
      const text = modelRequestText(await getScenarioModelBodies(request, prompt))
      expect(text).toContain('&lt;')
      expect(text).toContain('&amp;')
      expect(text).toContain('&quot;')
      expect(text).toContain('&#x27;')
      expect(count(text, '<source ')).toBeGreaterThan(0)
      expect(collectTaskToolCalls(task)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: expect.stringMatching(new RegExp(`${READ_DOCUMENT_TOOL}$`)),
            input: { document_id: document.id },
          }),
        ])
      )
      expect(extractTaskAnswer(task)).toBe(marker)
    } finally {
      await deleteProviderNativeKnowledgeFixture(
        request,
        PROVIDER_NATIVE_API_URL,
        resources.token,
        kb.id,
        documentId === null ? [] : [documentId]
      )
    }
  })

  async function scenario(
    request: APIRequestContext,
    prompt: string,
    steps: Parameters<typeof configureToolScenario>[2]
  ): Promise<void> {
    prompts.add(prompt)
    await configureToolScenario(request, prompt, steps)
  }

  async function sendCurrentTask(
    page: Page,
    request: APIRequestContext,
    prompt: string,
    expectedTaskId?: number
  ): Promise<unknown> {
    const knowledge = new ProviderNativeKnowledgePage(page)
    await knowledge.sendMessage(prompt)
    const taskId = await knowledge.waitForTaskId()
    if (expectedTaskId) {
      expect(taskId).toBe(expectedTaskId)
      // A follow-up task is already COMPLETED from the previous turn. Wait for
      // the new prompt to reach the model before terminal-state polling, otherwise
      // the test can read the previous completion and inspect stale model bodies.
      await expect
        .poll(async () => (await getScenarioModelBodies(request, prompt)).length, {
          message: `Follow-up prompt should reach the model: ${prompt}`,
          timeout: 30000,
        })
        .toBeGreaterThan(0)
    }
    await waitForTaskTerminal(resources.token, taskId)
    return getTask(request, resources.token, taskId)
  }
})

function toolStep(toolName: string, args: Record<string, unknown>) {
  return { toolCalls: [{ toolName, arguments: args }] }
}

function waitForAuthorizationTarget(page: Page, service: string) {
  return page.waitForResponse(
    response =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname.endsWith(`/dingtalk/services/${service}/authorization`),
    { timeout: 5_000 }
  )
}

async function setDingTalkDocsConnectorState(state: 'hide' | 'restore'): Promise<void> {
  await execFileAsync(
    'uv',
    ['run', '--no-sync', 'python', 'tests/e2e/dingtalk_docs_connector_state.py', state],
    { cwd: resolve(__dirname, '../../../../backend'), timeout: 5_000 }
  )
}

function makePrompt(caseId: string, prompt: string): string {
  return `${TEST_PREFIX} E2E-A2-${caseId} ${prompt}`
}

function count(value: string, fragment: string): number {
  return value.split(fragment).length - 1
}
