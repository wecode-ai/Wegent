// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect, type APIRequestContext, type Page } from '@playwright/test'
import type { DeviceListResponse } from '../../src/apis/devices'
import { ADMIN_USER } from '../config/test-users'
import { createApiClient } from './api-client'
import {
  openBlankProjectCreation,
  chooseCollaborationOption,
  selectCollaborationProjectView,
  webApi,
} from './collaboration-test-support'
import {
  authHeaders,
  clearToolScenario,
  configureToolScenario,
  PROVIDER_NATIVE_API_URL,
  PROVIDER_NATIVE_MOCK_URL,
  type ToolScenarioOptions,
  type ToolScenarioStep,
} from './provider-native-test-support'

const ISSUE_DESCRIPTION =
  'Collect reproducible evidence, preserve attachments, and return the result through Delivery.'

export interface IssueDispatchProjectFixture {
  issueId: string
  projectId: string
  projectPath: string
  workspaceId: string
}

export interface IssueDispatchMockModel {
  modelName: string
  token: string
}

interface ProjectAgent {
  id: string
  name: string
  wegentTeamId: number
}

function encoded(value: string): string {
  return encodeURIComponent(value)
}

export async function createIssueDispatchMockModel(
  request: APIRequestContext,
  suffix: string,
  protocol?: 'openai-responses'
): Promise<IssueDispatchMockModel> {
  const login = await createApiClient(request).login(ADMIN_USER.username, ADMIN_USER.password)
  const token = login.data?.access_token || ''
  expect(token).toBeTruthy()
  const modelName = `issue-dispatch-${suffix}-model`
  const response = await request.post(
    `${PROVIDER_NATIVE_API_URL}/api/v1/namespaces/default/models`,
    {
      headers: authHeaders(token),
      data: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Model',
        metadata: { name: modelName, namespace: 'default' },
        spec: {
          protocol: protocol ?? 'openai',
          isWeworkAvailable: true,
          modelConfig: {
            env: {
              model: 'openai',
              model_id: 'mock-issue-dispatch-model',
              api_key: 'mock-api-key',
              base_url: `${PROVIDER_NATIVE_MOCK_URL}/v1`,
            },
          },
        },
      },
    }
  )
  expect([200, 201], await response.text()).toContain(response.status())
  return { modelName, token }
}

export async function deleteIssueDispatchMockModel(
  request: APIRequestContext,
  model: IssueDispatchMockModel
): Promise<void> {
  const response = await request.delete(
    `${PROVIDER_NATIVE_API_URL}/api/v1/namespaces/default/models/${encodeURIComponent(
      model.modelName
    )}`,
    { headers: authHeaders(model.token) }
  )
  expect([200, 204, 404]).toContain(response.status())
}

export async function configureIssueDispatchModelScenario(
  request: APIRequestContext,
  matchText: string,
  steps: ToolScenarioStep[],
  options: ToolScenarioOptions = {}
): Promise<() => Promise<void>> {
  await configureToolScenario(request, matchText, steps, options)
  return () => clearToolScenario(request, matchText)
}

export async function createProjectFixture(
  page: Page,
  suffix: string,
  issueTitle: string
): Promise<IssueDispatchProjectFixture> {
  await page.goto('/collaboration', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('collaboration-platform-root')).toBeVisible()
  await page.getByTestId('collaboration-workspace-create').click()
  await page.getByTestId('collaboration-workspace-name-input').fill(`Dispatch Workspace ${suffix}`)
  await page
    .getByTestId('collaboration-workspace-description-input')
    .fill('Created through the real Wegent collaboration UI.')
  await page.getByTestId('collaboration-workspace-create-confirm').click()
  await expect(page).toHaveURL(/\/collaboration\/workspaces\/[^/?]+$/)

  const workspaceId = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1) ?? '')
  expect(workspaceId).not.toBe('')
  await openBlankProjectCreation(page)
  await page.getByTestId('collaboration-project-name-input').fill(`Dispatch Project ${suffix}`)
  await expect(page.getByTestId('collaboration-project-storage-local')).toHaveCount(0)
  await expect(page.getByTestId('collaboration-project-storage-cloud')).toHaveCount(0)
  await expect(page.getByText('本地协作', { exact: true })).toHaveCount(0)
  await expect(page.getByText('云端协作', { exact: true })).toHaveCount(0)
  await page.getByTestId('collaboration-project-create-confirm').click()

  await expect(page).toHaveURL(
    new RegExp(`/collaboration/workspaces/${encoded(workspaceId)}/projects/[^/?]+$`)
  )
  const projectId = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1) ?? '')
  expect(projectId).not.toBe('')
  const projectPath = `/collaboration/workspaces/${encoded(workspaceId)}/projects/${encoded(
    projectId
  )}`

  await initializeProjectExecutionEnvironment(page)
  const issueId = await createDispatchIssue(page, projectPath, issueTitle)
  return { issueId, projectId, projectPath, workspaceId }
}

export async function createDispatchIssue(page: Page, projectPath: string, issueTitle: string) {
  await page.getByTestId('collaboration-issue-create').click()
  await page.getByTestId('cloud-todo-title').fill(issueTitle)
  await page.getByTestId('cloud-todo-detail-description').fill(ISSUE_DESCRIPTION)
  await page.getByTestId('cloud-todo-create-confirm').click()
  await expect(page).toHaveURL(new RegExp(`${projectPath}/issues/[^/?]+$`))
  const issueId = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1) ?? '')
  expect(issueId).not.toBe('')
  await expect(page.getByTestId('collaboration-issue-detail')).toBeVisible()
  return issueId
}

export async function initializeProjectExecutionEnvironment(page: Page): Promise<string> {
  const deviceId =
    process.env.E2E_DEVICE_ID ||
    (process.env.E2E_SHARD_INDEX
      ? `e2e-platform-device-${process.env.E2E_SHARD_INDEX}`
      : 'e2e-claudecode-device')
  const { items } = await webApi<DeviceListResponse>(page, '/api/devices')
  const device = items.find(item => item.device_id === deviceId)
  expect(device, `Expected collaboration App device ${deviceId}`).toBeDefined()
  expect(device!.device_type).toBe('app')
  expect(device!.execution_target_id).toMatch(/^app-record-\d+$/)

  await selectCollaborationProjectView(page, 'manage')
  await page.getByTestId('collaboration-project-settings-environments').click()
  const prefix = 'collaboration-project-execution-environment'
  const initialize = page.getByTestId(`${prefix}-initialize-${device!.id}`)
  const actions = page.getByTestId(`${prefix}-actions-toggle-${device!.id}`)
  await expect(actions.or(page.getByTestId(`${prefix}-add`)).first()).toBeVisible()
  if ((await actions.count()) === 0) {
    await page.getByTestId(`${prefix}-add`).click()
    const candidate = page.getByTestId(`${prefix}-candidate-${device!.id}`)
    await expect(candidate).toBeVisible()
    await candidate.click()
  }
  await actions.click()
  await expect(initialize).toBeVisible()
  await initialize.click()
  await expect(page.getByTestId(`${prefix}-${device!.id}`)).toHaveAttribute(
    'data-preparation-state',
    'ready'
  )
  await selectCollaborationProjectView(page, 'board')
  await expect(
    page.getByTestId('collaboration-board'),
    'Return to the project board after initialization'
  ).toBeVisible({ timeout: 10000 })
  return String(device!.id)
}

export async function confirmDispatchRunner(page: Page, deviceId: string, modelName: string) {
  const dialog = page.getByTestId('runner-selection-dialog')
  await expect(dialog, 'Dispatch should request the missing environment and model').toBeVisible({
    timeout: 10000,
  })
  await dialog.getByTestId('runner-selection-environment').click()
  await page.getByTestId('runner-selection-environment-option-' + deviceId).click()
  const model = dialog.getByTestId('runner-selection-model')
  await expect(model).toBeEnabled()
  await chooseCollaborationOption(page, model, { label: modelName + ' · Cloud' })
  await expect(model).toContainText(modelName)
  await dialog.getByTestId('runner-selection-confirm').click()
  await expect(dialog).toBeHidden()
}

export async function addProjectMember(page: Page, userName: string): Promise<string> {
  await page.getByTestId('cloud-todo-detail-close').click()
  await expect(page.getByTestId('collaboration-issue-detail')).toHaveCount(0)
  await selectCollaborationProjectView(page, 'manage')
  await page.getByTestId('collaboration-project-settings-members').click()
  await expect(page).toHaveURL(url => url.searchParams.get('section') === 'members', {
    timeout: 10_000,
  })
  await page.getByTestId('cloud-project-members-toggle').click()
  await page.getByTestId('cloud-member-search').fill(userName)
  await chooseCollaborationOption(page, page.getByTestId('cloud-member-role'), {
    value: 'Developer',
  })
  const result = page
    .locator('[data-testid^="cloud-member-result-"]')
    .filter({ has: page.getByText(userName, { exact: true }) })
  await expect(result).toBeVisible()
  const resultTestId = await result.getAttribute('data-testid')
  const userId = resultTestId?.replace('cloud-member-result-', '')
  if (!userId) throw new Error(`Member search result for ${userName} did not expose a user ID`)
  await result.click()
  await expect(page.getByTestId(`cloud-project-member-${userId}`)).toBeVisible()
  return userId
}

export async function createProjectAgent(page: Page, name: string): Promise<ProjectAgent> {
  const issueDetail = page.getByTestId('collaboration-issue-detail')
  if ((await issueDetail.count()) > 0) {
    const closeButton = page.getByTestId('cloud-todo-detail-close')
    await expect(closeButton).toBeVisible()
    await closeButton.click()
    await expect(page).not.toHaveURL(/\/issues\//)
    await expect(issueDetail).toHaveCount(0)
  }
  await selectCollaborationProjectView(page, 'manage')
  await page.getByTestId('collaboration-project-settings-members').click()
  await page.getByTestId('project-agent-add').click()
  await page.getByTestId('project-agent-mode-create').click()
  await expect(page.getByTestId('web-agent-resource-creator')).toBeVisible()
  await page.getByTestId('web-agent-display-name').fill(name)
  await expect(page.getByTestId('web-agent-model')).toHaveCount(0)
  await page
    .getByTestId('web-agent-system-prompt')
    .fill('Execute only the assigned dispatch task and submit evidence through Delivery.')
  const projectId = new URL(page.url()).pathname.split('/projects/')[1]?.split('/')[0]
  if (!projectId) throw new Error('Unable to determine the current project')
  const saved = page.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/cloud-projects/${projectId}/chat-agents`
  )
  await page.getByTestId('web-agent-resource-create').click()
  expect((await saved).status()).toBe(201)
  await expect(page.getByTestId('web-agent-resource-creator')).toHaveCount(0)
  await expect(
    page.locator('[data-testid^="project-agent-row-"]').filter({ hasText: name })
  ).toBeVisible()
  const agents = await webApi<ProjectAgent[]>(
    page,
    `/api/v1/cloud-projects/${encoded(projectId)}/chat-agents`
  )
  const agent = agents.find(candidate => candidate.name === name)
  if (!agent) throw new Error(`Created project agent ${name} was not returned by the project API`)
  // Project bindings inherit routing from the team unless the project overrides it.
  expect(agent).toMatchObject({ executionPolicy: null, modelPolicy: null })
  const team = await webApi<{ bots: Array<{ bot: unknown }> }>(
    page,
    `/api/teams/${agent.wegentTeamId}`
  )
  expect(team.bots[0].bot).toMatchObject({
    execution_policy: { mode: 'user_select' },
    model_policy: { mode: 'user_select' },
  })
  return agent
}

export async function createCollaborationGroup(
  page: Page,
  projectId: string,
  name: string,
  members: {
    agents: Pick<ProjectAgent, 'id' | 'wegentTeamId'>[]
    humanId: string
    leader: { id: string; type: 'agent' | 'human' }
  }
): Promise<string> {
  await page.goto('/collaboration/agents?teamProject=' + encodeURIComponent(projectId))
  await expect(page.getByTestId('agent-market-project')).toHaveAttribute('data-value', projectId)
  await page.getByTestId('collaboration-group-open-create').click()
  await page.getByTestId('collaboration-group-name').fill(name)
  await page.getByTestId('collaboration-group-create-add-members').click()
  for (const agent of members.agents) {
    await page.getByTestId(`collaboration-group-create-member-agent-${agent.id}`).click()
  }
  if (members.humanId) {
    await page.getByTestId(`collaboration-group-create-member-human-${members.humanId}`).click()
  }
  await page.getByTestId('collaboration-group-create-add-members').click()
  if (members.leader.type === 'human') {
    // Human-led dispatch still needs to work for historical assignments.
    // The editor can add a person as an assistant, but cannot promote one.
    await expect(
      page.getByTestId('collaboration-group-remove-member-human-' + members.leader.id)
    ).toBeVisible()
    await expect(
      page.getByTestId('collaboration-group-leader-agent-' + members.agents[0].id)
    ).toBeVisible()
    await expect(
      page.getByTestId('collaboration-group-leader-human-' + members.leader.id)
    ).toHaveCount(0)
    await page.getByTestId('collaboration-group-create-cancel').click()
    const leader = { kind: 'human', id: members.leader.id, responsibility: '' }
    const historical = await webApi<{ id: string }>(
      page,
      '/api/v1/cloud-projects/' + encodeURIComponent(projectId) + '/collaboration-groups',
      {
        method: 'POST',
        body: {
          name,
          leader,
          members: [
            leader,
            // Historical human-led rosters stored Team IDs before project bindings.
            ...members.agents.map(agent => ({
              kind: 'agent',
              id: String(agent.wegentTeamId),
              responsibility: '',
            })),
          ],
          coordination_mode: 'manager',
        },
      }
    )
    return historical.id
  }
  await page.getByTestId('collaboration-group-leader').click()
  await page
    .getByTestId(`collaboration-group-leader-${members.leader.type}-${members.leader.id}`)
    .click()
  await page.getByTestId('collaboration-group-create').click()
  const detail = page.locator('div[data-testid^="collaboration-group-detail-"]').filter({
    hasText: name,
  })
  await expect(detail).toBeVisible()
  const testId = await detail.getAttribute('data-testid')
  const groupId = testId?.replace('collaboration-group-detail-', '')
  if (!groupId) throw new Error(`Created collaboration group ${name} did not expose its ID`)
  return groupId
}
