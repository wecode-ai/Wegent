import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { openCollaborationCatalog } from '../modules/collaboration-sidebar-navigation.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  confirmProjectDraftDiscard,
  waitForProjectCreateClosed,
} from '../modules/project-create-dialog-navigation.mjs'
import {
  expandCollaborationSpaces,
  reloadMainWindow,
  selectCollaborationProjectView,
} from '../modules/workspace-flows.mjs'
import {
  verifyTemplateDeletion,
  verifyTemplateDeletionPermissions,
} from '../modules/template-deletion-flow.mjs'
import {
  confirmProjectTemplateConfiguration,
  openProjectTemplateConfiguration,
} from '../modules/project-create-template-navigation.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const scoped = selector => `${CONTENT} ${selector}`
const testId = name => scoped(`[data-testid="${name}"]`)

export async function fillTemplateRoleBindings(control, count, onOptions = undefined) {
  const customize = testId('template-customize-main')
  await control.command('waitFor', customize, { visible: true })
  if ((await control.command('getAttribute', customize, { value: 'aria-expanded' })) === 'false') {
    await control.command('clickWhenEnabled', customize, { visible: true })
  }
  const coordinator = testId('template-role-main-role-0')
  await control.command('clickWhenEnabled', coordinator, { visible: true })
  await control.command('waitFor', `${coordinator}[aria-expanded="true"]`, { visible: true })
  const listId = await control.command('getAttribute', coordinator, { value: 'aria-controls' })
  assert.ok(listId, 'The coordinator selector must identify its open listbox')
  // Resolve the embedded lead from its own listbox before binding assistants.
  const leaderOption = `[id=${JSON.stringify(listId)}] [role="option"][data-value="agent:template-agent:main-role-0"]`
  await control.command('waitFor', leaderOption, { visible: true })
  await onOptions?.()
  await control.command('clickWhenEnabled', leaderOption, { visible: true })
  for (let index = 1; index < count; index++) {
    const target = testId(`template-role-main-role-${index}`)
    const value = `agent:template-agent:main-role-${index}`
    if (index === 1 && onOptions) {
      await control.command('waitFor', target + '[data-value=""]', {
        visible: true,
        timeoutMs: 5000,
      })
    }
    await control.command('select', target, { value })
    await control.command('waitFor', target + '[data-value="' + value + '"]', {
      visible: true,
      timeoutMs: 5000,
    })
  }
}

export function createDesktopScenario({ captureScreenshot, uiTimeoutMs, workbenchReadyTimeoutMs }) {
  let cloud
  let source
  let consumerToken
  let accountTemplate
  const projectName = `模板协作验收-${process.pid}`
  const savedName = `智能体标准流程-${process.pid}`
  const request = async (path, method = 'GET', values, token = cloud.authToken, expected) => {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(values === undefined ? {} : { body: JSON.stringify(values) }),
    })
    const text = await response.text()
    if (expected === undefined)
      assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`)
    else assert.equal(response.status, expected, `${method} ${path}: ${text}`)
    return text ? JSON.parse(text) : null
  }
  const capture = (control, name) =>
    captureScreenshot(control, `collaboration-templates-${name}.png`)
  const click = (control, name) => control.command('click', testId(name))
  const wait = (control, name, text, timeoutMs = uiTimeoutMs) =>
    control.command('waitFor', testId(name), { text, timeoutMs })
  const openTemplateProject = async (control, text) => {
    await click(control, 'template-use')
    const workspace = testId('collaboration-project-workspace-wework-local-workspace')
    const templateSection = testId('project-create-template-section')
    await control.command('waitFor', `${workspace}, ${templateSection}`, {
      timeoutMs: uiTimeoutMs,
    })
    if (Number(await control.command('getElementCount', workspace)) > 0) {
      await control.command('clickWhenEnabled', workspace, { timeoutMs: uiTimeoutMs })
    }
    await control.command('waitFor', templateSection, {
      ...(text ? { text } : {}),
      timeoutMs: uiTimeoutMs,
    })
  }

  const applyBindings = async control => {
    await control.command('clickWhenEnabled', testId('template-bindings-apply'), {
      timeoutMs: uiTimeoutMs,
    })
    // Group creation precedes routing and board persistence; wait for the whole operation.
    await control.command('waitFor', testId('template-bindings-apply'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
  }

  const verifyDeferredCreationRule = async (control, step) => {
    await click(control, 'collaboration-project-settings-automatic-processing')
    const enabled = scoped('[data-testid^="automatic-processing-enabled-"][aria-checked="true"]')
    await control.command(
      'waitFor',
      scoped('[data-testid^="automatic-processing-enabled-"][aria-checked="false"]'),
      { timeoutMs: uiTimeoutMs }
    )
    assert.equal(
      Number(await control.command('getElementCount', enabled)),
      0,
      'Templates with deferred native Agent configuration must keep automatic execution disabled'
    )
    await capture(control, step + '-automatic-processing-disabled')
    await click(control, 'collaboration-project-settings-sharing')
  }

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', 'POST')
      const definitions = JSON.parse(
        await readFile(
          new URL('../../../../shared/data/collaboration-templates.json', import.meta.url),
          'utf8'
        )
      )
      const document = structuredClone(definitions[0])
      document.metadata = { namespace: 'default', name: `collaboration-e2e-${process.pid}` }
      document.spec.displayName = `Shared workflow ${process.pid}`
      source = await request(`/api/v1/collaboration-templates/${document.metadata.name}`, 'PUT', {
        document,
        expectedRevision: null,
      })
      assert.equal(source.document.kind, 'Template')
      assert.equal(source.document.spec.category, 'collaboration')
      assert.equal(source.source, 'personal')
      const repeated = await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document, expectedRevision: null }
      )
      assert.equal(repeated.id, source.id, 'Saving the same identity duplicated a Kind')
      const password = `template-test-${process.pid}`
      const username = `template-consumer-${process.pid}`
      await request('/api/admin/users', 'POST', {
        user_name: username,
        password,
        role: 'user',
        auth_source: 'password',
      })
      consumerToken = (await request('/api/auth/login', 'POST', { user_name: username, password }))
        .access_token
      await verifyTemplateDeletionPermissions({ request, source, consumerToken })
      await request(
        `/api/v1/collaboration-templates/${source.id}`,
        'GET',
        undefined,
        consumerToken,
        404
      )
      const privateList = await request(
        '/api/v1/collaboration-templates',
        'GET',
        undefined,
        consumerToken
      )
      assert.ok(!privateList.items.some(item => item.id === source.id))
      await request('/api/resource-library/listings', 'POST', {
        resource_type: 'template',
        source_id: source.id,
        display_name: document.spec.displayName,
        version: document.spec.version,
        status: 'published',
      })
      for (let index = 0; index < 2; index++)
        await request(
          `/api/resource-library/listings/${source.id}/install`,
          'POST',
          { target_namespace: 'default' },
          consumerToken
        )
      const installed = await request(
        '/api/v1/collaboration-templates',
        'GET',
        undefined,
        consumerToken
      )
      assert.ok(
        installed.items.some(item => item.id === source.id),
        'Reference installation is absent from the shared library'
      )
      const updated = structuredClone(document)
      updated.spec.description = 'Changed configuration with the same version'
      await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document: updated, expectedRevision: source.revision },
        cloud.authToken,
        409
      )
      const outsideDefault = structuredClone(document)
      outsideDefault.metadata.namespace = 'system'
      await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document: outsideDefault, expectedRevision: source.revision },
        cloud.authToken,
        400
      )
      updated.spec.version = '2.0.0'
      await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document: updated, expectedRevision: 'stale' },
        cloud.authToken,
        409
      )
      const latest = await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document: updated, expectedRevision: source.revision }
      )
      assert.equal(latest.id, source.id)
      assert.notEqual(latest.revision, source.revision)
      const listings = await request(
        `/api/resource-library/listings?resource_type=template&keyword=${encodeURIComponent(document.spec.displayName)}`,
        'GET',
        undefined,
        consumerToken
      )
      assert.equal(
        listings.items.find(item => item.id === source.id)?.current_version.version,
        '2.0.0'
      )
      const read = await request(
        `/api/v1/collaboration-templates/${source.id}`,
        'GET',
        undefined,
        consumerToken
      )
      assert.equal(read.document.spec.version, '2.0.0')
      assert.equal(read.source, 'downloaded')
      await request(`/api/resource-library/listings/${source.id}/publication`, 'PUT', {
        status: 'archived',
      })
      await request(
        `/api/resource-library/listings/${source.id}/install`,
        'DELETE',
        undefined,
        consumerToken
      )
      await request(
        `/api/v1/collaboration-templates/${source.id}`,
        'GET',
        undefined,
        consumerToken,
        404
      )
      const revoked = await request(
        '/api/v1/collaboration-templates',
        'GET',
        undefined,
        consumerToken
      )
      assert.ok(!revoked.items.some(item => item.id === source.id))
      const sharedDocument = structuredClone(document)
      sharedDocument.metadata.name = `consumer-workflow-${process.pid}`
      sharedDocument.spec.displayName = `Account workflow ${process.pid}`
      accountTemplate = await request(
        `/api/v1/collaboration-templates/${sharedDocument.metadata.name}`,
        'PUT',
        { document: sharedDocument, expectedRevision: null },
        consumerToken
      )
      await request(
        '/api/resource-library/listings',
        'POST',
        {
          resource_type: 'template',
          source_id: accountTemplate.id,
          display_name: sharedDocument.spec.displayName,
          version: sharedDocument.spec.version,
          status: 'published',
        },
        consumerToken
      )
      await request(`/api/resource-library/listings/${accountTemplate.id}/install`, 'POST', {
        target_namespace: 'default',
      })
      await request(
        `/api/resource-library/listings/${accountTemplate.id}/publication`,
        'PUT',
        { status: 'archived' },
        consumerToken
      )
      await request(
        `/api/resource-library/listings/${source.id}/publication`,
        'PUT',
        { version: '3.0.0' },
        cloud.authToken,
        409
      )
      const invalid = structuredClone(updated)
      invalid.spec.resources.collaboration.credentials = { token: 'not-a-real-secret' }
      await request(
        `/api/v1/collaboration-templates/${document.metadata.name}`,
        'PUT',
        { document: invalid, expectedRevision: latest.revision },
        cloud.authToken,
        422
      )
    },
    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await wait(control, 'collaboration-platform-root')
      await expandCollaborationSpaces(control, CONTENT)
      await openCollaborationCatalog(control, 'templates')
      await click(control, 'template-tab-available')
      await wait(
        control,
        `template-card-${accountTemplate.id}`,
        accountTemplate.document.spec.displayName
      )
      await capture(control, '00-account-available')
      await click(control, `template-details-${accountTemplate.id}`)
      await wait(control, 'collaboration-template-preview')
      await capture(control, '00-account-preview')
      // Singleton workspace routing requires the independently loaded local catalog.
      await wait(control, 'collaboration-workspace-wework-local-workspace')
      await openTemplateProject(control, accountTemplate.document.spec.displayName)
      await capture(control, '00-account-download')
      await click(control, 'collaboration-project-create-cancel')
      await confirmProjectDraftDiscard(control)
      await waitForProjectCreateClosed(control, CONTENT, uiTimeoutMs)
      await wait(
        control,
        `template-card-${accountTemplate.document.metadata.name}`,
        accountTemplate.document.spec.displayName
      )
      await click(control, 'template-tab-discover')
      await wait(control, 'template-card-product-lifecycle', '产品全流程')
      await capture(control, '01-discover')
      await click(control, 'template-details-product-lifecycle')
      await wait(control, 'collaboration-template-preview', '发布交付')
      await wait(control, 'template-preview-routing', '项目负责人')
      const delivery = 'template-stage-main:stage-5'
      await wait(control, delivery, '人工确认后发布并核验结果')
      const deliveryText = await control.command('getText', testId(delivery))
      assert.match(deliveryText, /交付负责人/)
      assert.match(deliveryText, /发布清单、使用文档、交接与回滚预案/)
      await control.command('waitFor', testId('template-use-existing') + ':enabled', {
        visible: true,
      })
      await capture(control, '02-preview')
      await openTemplateProject(control)
      await control.command(
        'waitFor',
        testId('collaboration-project-create-confirm') + ':enabled',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('collaboration-project-create-confirm') + ':disabled'
          )
        ),
        0,
        'A self-contained template must be ready without selecting existing Agents'
      )
      await openProjectTemplateConfiguration(control, CONTENT)
      await capture(control, '02-create')
      await click(control, 'template-customize-main')
      await control.command('select', testId('template-role-main-role-1'), { value: '' })
      await control.command('waitFor', testId('collaboration-project-name-input'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('project-create-template-configuration-apply') + ':disabled'
          )
        ),
        1,
        'Unbound roles did not block template configuration'
      )
      await capture(control, '02-roles')
      await fillTemplateRoleBindings(control, 6, () => capture(control, '02-role-options'))
      await capture(control, '02-roles-configured')
      await confirmProjectTemplateConfiguration(control, CONTENT)
      await control.command('fill', testId('collaboration-project-name-input'), {
        value: projectName,
      })
      // Exercise deferred setup explicitly. The current device is preselected by default.
      await click(control, 'template-environment-selection-toggle')
      const device = scoped('[data-testid^="template-authorize-environment-"][aria-checked="true"]')
      await control.command('waitFor', device, { timeoutMs: uiTimeoutMs })
      await control.command('click', device)
      await control.command('waitFor', device, { visible: false, timeoutMs: uiTimeoutMs })
      await click(control, 'template-environment-selection-toggle')
      await capture(control, '03-create-bindings')
      await control.command('clickWhenEnabled', testId('collaboration-project-create-confirm'), {
        timeoutMs: uiTimeoutMs,
      })
      // Creation configures template resources before onCreated closes the form.
      await waitForProjectCreateClosed(control, CONTENT, workbenchReadyTimeoutMs)
      await wait(control, 'cloud-project-header-title', projectName, workbenchReadyTimeoutMs)
      await capture(control, '03-project-board')
      await selectCollaborationProjectView(control, CONTENT, 'manage', uiTimeoutMs)
      await click(control, 'collaboration-project-settings-members')
      const row = scoped('[data-testid^="project-agent-row-"]')
      const root = row + '[data-depth="0"]'
      await control.command('waitFor', root, { text: '项目负责人', timeoutMs: uiTimeoutMs })
      assert.equal(Number(await control.command('getElementCount', root)), 1)
      const rootId = (await control.command('getAttribute', root, { value: 'data-testid' })).slice(
        'project-agent-row-'.length
      )
      assert.equal(
        Number(await control.command('getElementCount', row + '[data-leader-id="' + rootId + '"]')),
        5
      )
      await capture(control, '03-project-members')
      await click(control, 'collaboration-project-settings-sharing')
      await wait(control, 'project-template-settings')
      await capture(control, '04-sharing-settings')
      await control.command('clickWhenEnabled', testId('project-template-save'))
      // Saving first snapshots the project asynchronously before mounting the dialog.
      await wait(control, 'template-save-name')
      await control.command('fill', testId('template-save-name'), { value: savedName })
      await capture(control, '04-name')
      await click(control, 'template-save-confirm')
      await wait(control, 'project-template-save-result', '已同步到云端')
      await capture(control, '05-saved')
      const mine = await request('/api/v1/collaboration-templates')
      const saved = mine.items.find(item => item.displayName === savedName)
      assert.ok(saved, 'Desktop save did not reach the real Kind-backed API')
      const savedDefinition = await request(`/api/v1/collaboration-templates/${saved.id}`)
      assert.equal(savedDefinition.document.spec.resources.collaboration.groups.length, 1)
      await verifyDeferredCreationRule(control, '07')
      await control.command('clickWhenEnabled', testId('project-template-import'), {
        timeoutMs: uiTimeoutMs,
      })
      await capture(control, '07-select-template')
      await click(control, 'template-details-research-analysis')
      await wait(control, 'collaboration-template-preview')
      await capture(control, '07-research-preview')
      await click(control, 'template-use')
      await fillTemplateRoleBindings(control, 3)
      await capture(control, '08-import-bindings')
      await applyBindings(control)
      await wait(control, 'project-template-applied', '已导入「调研分析」')
      await wait(control, 'project-template-applied', '已有事项请手动指派')
      await wait(control, 'project-template-open-automation', '查看自动处理')
      const verifyTree = async (leader, assistant) => {
        await click(control, 'collaboration-project-settings-members')
        await control.command('waitFor', root, {
          text: '项目负责人',
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(Number(await control.command('getElementCount', root)), 1)
        const child = row + '[data-depth="1"][data-leader-id="' + rootId + '"]'
        await control.command('waitFor', child, {
          text: leader,
          timeoutMs: uiTimeoutMs,
        })
        const leaderId = (
          await control.command('getAttribute', child, { text: leader, value: 'data-testid' })
        ).slice('project-agent-row-'.length)
        await control.command(
          'waitFor',
          row + '[data-depth="2"][data-leader-id="' + leaderId + '"]',
          {
            text: assistant,
            timeoutMs: uiTimeoutMs,
          }
        )
      }
      await verifyTree('协调负责人', '分析核验')
      await capture(control, '09-imported-assistants')
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      await reloadMainWindow(control, 'Template-created project did not reload')
      await wait(control, 'cloud-project-header-title', projectName, workbenchReadyTimeoutMs)
      await selectCollaborationProjectView(control, CONTENT, 'manage', uiTimeoutMs)
      await verifyTree('协调负责人', '分析核验')
      await capture(control, '10-persisted')
      await verifyDeferredCreationRule(control, '10')
      await click(control, 'project-template-import')
      await capture(control, '10-select-template')
      await click(control, 'template-details-content-creation')
      await wait(control, 'collaboration-template-preview')
      await capture(control, '10-content-preview')
      await click(control, 'template-use')
      await fillTemplateRoleBindings(control, 3)
      await control.command('fill', testId('template-group-name-main'), { value: '内容负责人' })
      await capture(control, '11-leader-name')
      await applyBindings(control)
      await verifyTree('内容负责人', '内容审校')
      await capture(control, '11-leader-created-from-template')
      await control.command('scrollIntoViewAsUser', row, { text: '内容审校' })
      await capture(control, '11-last-member')
      await verifyTemplateDeletion(control, { request, captureScreenshot })

      // Reuse the project created above. Review the destination and cancel before writing.
      await click(control, 'template-details-product-lifecycle')
      await control.command('clickWhenEnabled', testId('template-use-existing'), {
        timeoutMs: 5000,
      })
      await wait(control, 'template-destination-search', undefined, 5000)
      await control.command('fill', testId('template-destination-search'), { value: projectName })
      const destination = scoped('[data-testid^="template-project-"]')
      await control.command('waitFor', destination, {
        text: projectName,
        visible: true,
        timeoutMs: 5000,
      })
      await control.command('click', destination, { text: projectName })
      await wait(control, 'template-project-changes', projectName, 5000)
      await click(control, 'template-bindings-cancel')
      await wait(control, 'template-destination-search', undefined, 5000)
      await click(control, 'collaboration-template-close')
    },
  }
}
